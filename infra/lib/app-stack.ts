import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/** Records why a cdk-nag finding doesn't apply, next to the construct it's about. */
const acknowledge = (scope: Construct, id: string, reason: string) =>
    cdk.Validations.of(scope).acknowledge({ id: `AwsSolutions-${id}`, reason });

export interface AppStackProps extends cdk.StackProps {
    /** Repository root: the Docker build context. */
    root: string;
    /** KEY=VALUE pairs from versions.env, passed to the image build. */
    versions: Record<string, string>;
    /** Name of an existing Secrets Manager secret holding APP_KEY. */
    appKeySecret: string;
    postgresVersion: string;
    /** Major version a blue/green upgrade will move to: creates its parameter group ahead of time. */
    postgresUpgradeVersion?: string;
    cpu: number;
    memory: number;
    /** Serve HTTPS on this name; needs certificateArn. Without it the app runs on the ALB's HTTP address. */
    domainName?: string;
    certificateArn?: string;
}

/**
 * Two Fargate services run processes from the same image.
 *
 * The app service runs one task:
 *   migrate    runs first and exits; the others wait for it to succeed
 *   web        serves HTTP behind the ALB
 *   worker     queue:work
 * Deploys start the new task before stopping the old one, so web has no
 * downtime. The service runs exactly one task, so a deploy never runs
 * migrations concurrently (the framework takes no migration lock).
 *
 * The scheduler service runs schedule:work in its own task. A deploy stops the
 * old scheduler before starting the new one, so scheduled tasks never run
 * twice, and only after the app service (and its migrations) is stable.
 *
 * Scale up with the cpu/memory context. To scale out, make web autoscale and
 * move migrations to a deploy step.
 */
export class AppStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props: AppStackProps) {
        super(scope, id, props);

        const https = Boolean(props.domainName && props.certificateArn);

        // Tasks get public IPs (reachable only from the ALB) so no NAT gateway is needed.
        const vpc = new ec2.Vpc(this, 'Vpc', {
            maxAzs: 2,
            natGateways: 0,
            subnetConfiguration: [
                { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
                { name: 'database', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
            ],
            flowLogs: {
                all: {
                    destination: ec2.FlowLogDestination.toCloudWatchLogs(
                        new logs.LogGroup(this, 'FlowLogs', {
                            retention: logs.RetentionDays.ONE_MONTH,
                            removalPolicy: cdk.RemovalPolicy.DESTROY,
                        }),
                    ),
                },
            },
        });

        // Blue/green deployments replicate through logical replication. The construct ID carries
        // the major version so the group a blue/green upgrade created, and switched the instance
        // to, is the one the stack adopts once POSTGRES_VERSION is raised to match.
        const postgres = (major: string) =>
            rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.of(major, major) });
        const parameterGroup = (major: string) =>
            new rds.ParameterGroup(this, `Postgres${major}Parameters`, {
                engine: postgres(major),
                parameters: { 'rds.logical_replication': '1' },
            });

        const database = new rds.DatabaseInstance(this, 'Database', {
            engine: postgres(props.postgresVersion),
            parameterGroup: parameterGroup(props.postgresVersion),
            // Normally a no-op: blue/green has already upgraded the instance when POSTGRES_VERSION
            // is raised. Raising it without blue/green upgrades in place, with an outage.
            allowMajorVersionUpgrade: true,
            instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            databaseName: 'laravel',
            // Only URL-unreserved punctuation (- . _ ~), so the password can sit in DATABASE_URL
            // unescaped. Secrets Manager requires at least one punctuation character to remain.
            credentials: rds.Credentials.fromGeneratedSecret('laravel', {
                excludeCharacters: ' !"#$%&\'()*+,/:;<=>?@[\\]^`{|}',
            }),
            storageEncrypted: true,
            storageType: rds.StorageType.GP3,
            allocatedStorage: 20,
            maxAllocatedStorage: 100,
            backupRetention: cdk.Duration.days(7),
            deletionProtection: true,
            removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
        });
        acknowledge(database, 'RDS3', 'Single-AZ keeps a small app cheap; backups and snapshots cover recovery.');
        acknowledge(
            database,
            'RDS11',
            'A non-default port adds no protection: only the app security group can reach it.',
        );
        acknowledge(
            database,
            'SMG4',
            'Rotating the password would break DATABASE_URL, composed from it at deploy time. Rotation would also need a Secrets Manager VPC endpoint, since there is no NAT.',
        );

        // The app reads one DATABASE_URL, so compose it from the generated credentials.
        // RDS enforces TLS; the scratch image doesn't carry the RDS CA, so encrypt without verifying.
        const password = database.secret!.secretValueFromJson('password').unsafeUnwrap();
        const databaseUrl = new secretsmanager.Secret(this, 'DatabaseUrl', {
            description: 'DATABASE_URL for the app',
            secretStringValue: cdk.SecretValue.unsafePlainText(
                `postgres://laravel:${password}@${database.dbInstanceEndpointAddress}:${database.dbInstanceEndpointPort}/laravel?sslmode=require`,
            ),
        });
        acknowledge(
            databaseUrl,
            'SMG4',
            'Derived from the database password, which is not rotated (see the database).',
        );

        const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', { vpc, internetFacing: true });
        acknowledge(loadBalancer, 'EC23', 'The public entry point to the app.');
        acknowledge(loadBalancer, 'ELB2', 'Access logs need an S3 bucket; the app logs requests itself.');
        const appUrl = https ? `https://${props.domainName}` : `http://${loadBalancer.loadBalancerDnsName}`;

        const taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
            cpu: props.cpu,
            memoryLimitMiB: props.memory,
            runtimePlatform: {
                cpuArchitecture: ecs.CpuArchitecture.ARM64,
                operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
            },
        });

        const image = ecs.ContainerImage.fromAsset(props.root, {
            platform: Platform.LINUX_ARM64,
            buildArgs: props.versions,
            exclude: ['infra'],
        });

        const logGroup = new logs.LogGroup(this, 'Logs', {
            retention: logs.RetentionDays.ONE_MONTH,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        const appKey = secretsmanager.Secret.fromSecretNameV2(this, 'AppKey', props.appKeySecret);

        const addProcess = (
            task: ecs.FargateTaskDefinition,
            name: string,
            command?: string[],
            options: Partial<ecs.ContainerDefinitionOptions> = {},
        ) =>
            task.addContainer(name, {
                image,
                command,
                logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: name }),
                environment: {
                    APP_ENV: 'production',
                    APP_DEBUG: 'false',
                    APP_URL: appUrl,
                    LOG_CHANNEL: 'stderr',
                    LOG_LEVEL: 'info',
                    DB_CONNECTION: 'postgres',
                    // 3 long-running processes × 5, doubled while a deploy overlaps tasks,
                    // stays well under a t4g.micro's ~80 connections.
                    DB_MAX_CONNECTIONS: '5',
                    SESSION_DRIVER: 'database',
                    CACHE_STORE: 'database',
                    QUEUE_CONNECTION: 'database',
                    SERVER_MAX_CONNECTIONS: '2048',
                },
                secrets: {
                    APP_KEY: ecs.Secret.fromSecretsManager(appKey),
                    DATABASE_URL: ecs.Secret.fromSecretsManager(databaseUrl),
                },
                ...options,
            });

        const migrate = addProcess(taskDefinition, 'migrate', ['migrate', '--force'], { essential: false });
        const processes = [
            addProcess(taskDefinition, 'web', undefined, { portMappings: [{ containerPort: 8000 }] }),
            addProcess(taskDefinition, 'worker', ['queue:work', '--concurrency=4']),
        ];
        for (const container of processes) {
            container.addContainerDependencies({
                container: migrate,
                condition: ecs.ContainerDependencyCondition.SUCCESS,
            });
        }

        const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
        acknowledge(
            cluster,
            'ECS4',
            'Container Insights is billed per metric; the default ECS metrics are enough for one task.',
        );
        const service = new ecs.FargateService(this, 'Service', {
            cluster,
            taskDefinition,
            desiredCount: 1,
            // Start the new task (and its migrations) before stopping the old one.
            minHealthyPercent: 100,
            maxHealthyPercent: 200,
            circuitBreaker: { rollback: true },
            assignPublicIp: true,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        });
        database.connections.allowDefaultPortFrom(service);

        const schedulerTask = new ecs.FargateTaskDefinition(this, 'SchedulerTask', {
            cpu: 256,
            memoryLimitMiB: 512,
            runtimePlatform: taskDefinition.runtimePlatform,
        });
        addProcess(schedulerTask, 'scheduler', ['schedule:work']);
        for (const task of [taskDefinition, schedulerTask]) {
            acknowledge(
                task,
                'ECS2',
                'The environment holds plain configuration; APP_KEY and DATABASE_URL come from Secrets Manager.',
            );
            acknowledge(
                task,
                'IAM5[Resource::*]',
                'ecr:GetAuthorizationToken, for pulling the image, only accepts Resource "*".',
            );
        }

        const scheduler = new ecs.FargateService(this, 'Scheduler', {
            cluster,
            taskDefinition: schedulerTask,
            desiredCount: 1,
            // Stop the old scheduler before starting the new one: never two at once.
            minHealthyPercent: 0,
            maxHealthyPercent: 100,
            circuitBreaker: { rollback: true },
            assignPublicIp: true,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        });
        // Roll the scheduler only once the app service, and so its migrations, is stable.
        scheduler.node.addDependency(service);
        database.connections.allowDefaultPortFrom(scheduler);

        const listener = https
            ? loadBalancer.addListener('Https', {
                  port: 443,
                  certificates: [elbv2.ListenerCertificate.fromArn(props.certificateArn!)],
                  sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
              })
            : loadBalancer.addListener('Http', { port: 80 });
        if (https) {
            loadBalancer.addRedirect();
        }

        listener.addTargets('Web', {
            port: 8000,
            protocol: elbv2.ApplicationProtocol.HTTP,
            targets: [service.loadBalancerTarget({ containerName: 'web', containerPort: 8000 })],
            healthCheck: { path: '/up', interval: cdk.Duration.seconds(15), healthyThresholdCount: 2 },
            deregistrationDelay: cdk.Duration.seconds(30),
        });

        new cdk.CfnOutput(this, 'Url', { value: appUrl });
        new cdk.CfnOutput(this, 'LoadBalancerDns', {
            value: loadBalancer.loadBalancerDnsName,
            description: https ? `Point ${props.domainName} at this (CNAME or Route 53 alias)` : 'The app address',
        });
        new cdk.CfnOutput(this, 'LogGroup', { value: logGroup.logGroupName });
        new cdk.CfnOutput(this, 'DatabaseArn', { value: database.instanceArn });
        if (props.postgresUpgradeVersion) {
            new cdk.CfnOutput(this, 'UpgradeParameterGroup', {
                value: parameterGroup(props.postgresUpgradeVersion).bindToInstance({}).parameterGroupName!,
            });
        }
    }
}
