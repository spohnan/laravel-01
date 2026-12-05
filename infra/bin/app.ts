import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';

import { AppStack } from '../lib/app-stack.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

const versions = Object.fromEntries(
    readFileSync(`${root}/versions.env`, 'utf8')
        .split('\n')
        .filter((line) => /^[A-Z_]+=/.test(line))
        .map((line) => line.split('=', 2) as [string, string]),
);

const app = new cdk.App();
const context = (key: string) => app.node.tryGetContext(key);
cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app));

new AppStack(app, context('stackName'), {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
    root,
    versions,
    appKeySecret: context('appKeySecret'),
    // Overridden by db-upgrade.sh between blue/green steps, and to run a rehearsal stack on an older version.
    postgresVersion: context('postgresVersion') ?? versions.POSTGRES_VERSION,
    postgresUpgradeVersion: context('postgresUpgradeVersion'),
    cpu: Number(context('cpu')),
    memory: Number(context('memory')),
    domainName: context('domainName'),
    certificateArn: context('certificateArn'),
});
