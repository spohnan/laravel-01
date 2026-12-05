import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as cdk from 'aws-cdk-lib';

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

new AppStack(app, 'Laravel01', {
    env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
    root,
    versions,
    appKeySecret: context('appKeySecret'),
    postgresVersion: versions.POSTGRES_VERSION,
    cpu: Number(context('cpu')),
    memory: Number(context('memory')),
    domainName: context('domainName'),
    certificateArn: context('certificateArn'),
});
