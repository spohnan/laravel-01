import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

export interface AppStackProps extends cdk.StackProps {
    /** Repository root: the Docker build context. */
    root: string;
    /** KEY=VALUE pairs from versions.env, passed to the image build. */
    versions: Record<string, string>;
    /** Name of an existing Secrets Manager secret holding APP_KEY. */
    appKeySecret: string;
    postgresVersion: string;
    cpu: number;
    memory: number;
    /** Serve HTTPS on this name; needs certificateArn. Without it the app runs on the ALB's HTTP address. */
    domainName?: string;
    certificateArn?: string;
}

/**
 * One Fargate task runs every process from the same image:
 *
 *   migrate    runs first and exits; the others wait for it to succeed
 *   web        serves HTTP behind the ALB
 *   worker     queue:work
 *   scheduler  schedule:work
 *
 * The service runs exactly one task, so the scheduler never runs twice and
 * a deploy never runs migrations concurrently (the framework takes no
 * migration lock). Scale up with the cpu/memory context. To scale out, split
 * web onto its own autoscaled service and move migrations to a deploy step.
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
        });

        const database = new rds.DatabaseInstance(this, 'Database', {
            engine: rds.DatabaseInstanceEngine.postgres({
                version: rds.PostgresEngineVersion.of(props.postgresVersion, props.postgresVersion),
            }),
            instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            databaseName: 'laravel',
            // Alphanumeric only, so the password can sit in DATABASE_URL unescaped.
            credentials: rds.Credentials.fromGeneratedSecret('laravel', {
                excludeCharacters: ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
            }),
            storageEncrypted: true,
            storageType: rds.StorageType.GP3,
            allocatedStorage: 20,
            maxAllocatedStorage: 100,
            backupRetention: cdk.Duration.days(7),
            deletionProtection: true,
            removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
        });

        // The app reads one DATABASE_URL, so compose it from the generated credentials.
        // RDS enforces TLS; the scratch image doesn't carry the RDS CA, so encrypt without verifying.
        const password = database.secret!.secretValueFromJson('password').unsafeUnwrap();
        const databaseUrl = new secretsmanager.Secret(this, 'DatabaseUrl', {
            description: 'DATABASE_URL for the app',
            secretStringValue: cdk.SecretValue.unsafePlainText(
                `postgres://laravel:${password}@${database.dbInstanceEndpointAddress}:${database.dbInstanceEndpointPort}/laravel?sslmode=require`,
            ),
        });

        const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', { vpc, internetFacing: true });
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

        const addProcess = (name: string, command?: string[], options: Partial<ecs.ContainerDefinitionOptions> = {}) =>
            taskDefinition.addContainer(name, {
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
                    // 3 long-running processes × 5 stays well under a t4g.micro's ~80 connections.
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

        const migrate = addProcess('migrate', ['migrate', '--force'], { essential: false });
        const processes = [
            addProcess('web', undefined, { portMappings: [{ containerPort: 8000 }] }),
            addProcess('worker', ['queue:work', '--concurrency=4']),
            addProcess('scheduler', ['schedule:work']),
        ];
        for (const container of processes) {
            container.addContainerDependencies({
                container: migrate,
                condition: ecs.ContainerDependencyCondition.SUCCESS,
            });
        }

        const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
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
    }
}
