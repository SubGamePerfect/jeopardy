#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { JeopardyStack } from '../lib/jeopardy-stack';

const app = new cdk.App();
new JeopardyStack(app, 'JeopardyIsolatedTestStack', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' },
  domainName: '',
  hostedZoneName: '',
  isolatedTest: true,
});
