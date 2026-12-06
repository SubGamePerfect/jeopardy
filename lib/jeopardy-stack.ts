import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as eventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import {
  HttpApi,
  HttpMethod,
  HttpRouteKey,
  WebSocketApi,
  WebSocketStage,
  CorsHttpMethod,
} from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as path from 'path';

// ── Stack props ────────────────────────────────────────────────────────────────

export interface JeopardyStackProps extends cdk.StackProps {
  domainName: string;       // e.g. jeopardy.allmon.digital
  hostedZoneName: string;   // e.g. allmon.digital
  isolatedTest?: boolean;
}

// ── Stack ──────────────────────────────────────────────────────────────────────

export class JeopardyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: JeopardyStackProps) {
    super(scope, id, props);

    const { domainName, hostedZoneName } = props;
    const isolatedTest = props.isolatedTest === true;
    if (isolatedTest && this.stackName !== 'JeopardyIsolatedTestStack') {
      throw new Error('Isolated test resources require the JeopardyIsolatedTestStack stack name');
    }
    const quickGameContext = this.node.tryGetContext('enableQuickGame');
    const quickGameEnabled = quickGameContext === true || quickGameContext === 'true';
    const groundedContext = this.node.tryGetContext('groundedGeneration');
    const groundedGeneration = !(groundedContext === false || groundedContext === 'false');
    const textModelId = 'us.amazon.nova-2-lite-v1:0';
    const embeddingModelId = 'amazon.titan-embed-text-v2:0';
    // TypeSafe Jev answers closed-set judgments (answer judging, fit, fact checks, audits); Nova stays the fallback.
    const jevContext = this.node.tryGetContext('jevDecisions');
    const jevDecisions = !(jevContext === false || jevContext === 'false');
    const typesafeKeyName = '/jeopardy/typesafe-api-key';
    const typesafeKey = ssm.StringParameter.fromSecureStringParameterAttributes(this, 'TypesafeApiKey', {
      parameterName: typesafeKeyName,
    });
    const jevEnvironment: Record<string, string> = jevDecisions ? { TYPESAFE_API_KEY_PARAMETER: typesafeKeyName } : {};
    // Voiced host (ElevenLabs) for quick games; the API key lives in SSM, never in the template.
    // Audio is served through the CloudFront distribution, which the isolated stack does not have.
    const hostVoiceContext = this.node.tryGetContext('hostVoice');
    const hostVoice = quickGameEnabled && !isolatedTest && !(hostVoiceContext === false || hostVoiceContext === 'false');
    const elevenLabsKeyName = '/jeopardy/elevenlabs-api-key';

    // ── Hosted Zone lookup ──────────────────────────────────────────────────
    const hostedZone = isolatedTest ? undefined : route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: hostedZoneName,
    });

    // ── ACM Certificate (must be in us-east-1 for CloudFront) ──────────────
    const certificate = hostedZone ? new acm.Certificate(this, 'Certificate', {
      domainName,
      validation: acm.CertificateValidation.fromDns(hostedZone),
    }) : undefined;

    // ── Cognito User Pool ───────────────────────────────────────────────────
    const userPool = new cognito.UserPool(this, 'UserPool', {
      ...(isolatedTest ? {} : { userPoolName: 'JeopardyHosts' }),
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: false,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const userPoolClient = new cognito.UserPoolClient(this, 'UserPoolClient', {
      userPool,
      ...(isolatedTest ? {} : { userPoolClientName: 'JeopardyWebClient' }),
      authFlows: {
        userSrp: true,
      },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.EMAIL, cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: [isolatedTest ? 'http://localhost:5173/' : `https://${domainName}/`],
        logoutUrls: [isolatedTest ? 'http://localhost:5173/' : `https://${domainName}/`],
      },
      preventUserExistenceErrors: true,
    });

    // ── DynamoDB — Sets table ───────────────────────────────────────────────
    const setsTable = new dynamodb.TableV2(this, 'SetsTable', {
      ...(isolatedTest ? {} : { tableName: 'JeopardySets' }),
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const questionBankTable = new dynamodb.TableV2(this, 'QuestionBankTable', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ── S3 — Question topic index (built offline by bin/topic-bank-build.ts) ──
    const indexBucket = new s3.Bucket(this, 'QuestionIndexBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: isolatedTest ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: isolatedTest,
    });

    // ── DynamoDB — Games table ──────────────────────────────────────────────
    const gamesTable = new dynamodb.TableV2(this, 'GamesTable', {
      ...(isolatedTest ? {} : { tableName: 'JeopardyGames' }),
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      dynamoStream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      globalSecondaryIndexes: [
        {
          indexName: 'ConnIdIndex',
          partitionKey: { name: 'connId', type: dynamodb.AttributeType.STRING },
          projectionType: dynamodb.ProjectionType.ALL,
        },
      ],
    });

    // ── Shared Lambda environment + defaults ────────────────────────────────
    const commonLambdaProps: Partial<lambdaNodejs.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      bundling: {
        externalModules: ['@aws-sdk/*'],
        minify: true,
        sourceMap: false,
      },
      environment: {
        SETS_TABLE: setsTable.tableName,
        GAMES_TABLE: gamesTable.tableName,
      },
    };

    // ── Lambda — Sets CRUD ──────────────────────────────────────────────────
    const setsHandler = new lambdaNodejs.NodejsFunction(this, 'SetsHandler', {
      ...commonLambdaProps,
      entry: path.join(__dirname, '../lambda/sets/handler.ts'),
      handler: 'handler',
      ...(isolatedTest ? {} : { functionName: 'JeopardySetsHandler' }),
    });
    setsTable.grantReadWriteData(setsHandler);

    const generateSetHandler = new lambdaNodejs.NodejsFunction(this, 'GenerateSetHandler', {
      ...commonLambdaProps,
      environment: {
        ...commonLambdaProps.environment,
        QUESTION_BANK_TABLE: questionBankTable.tableName,
        INDEX_BUCKET: indexBucket.bucketName,
        TEXT_MODEL_ID: textModelId,
        EMBEDDING_MODEL_ID: embeddingModelId,
        GROUNDED_GENERATION: groundedGeneration ? 'on' : 'off',
        GENERATION_USER_DAILY_LIMIT: '30',
        GENERATION_GLOBAL_DAILY_LIMIT: '3000',
        ...jevEnvironment,
      },
      entry: path.join(__dirname, '../lambda/sets/generate.ts'),
      handler: 'handler',
      // The index is held in memory; 1769 MB is one full vCPU for vector search.
      memorySize: 1769,
      timeout: cdk.Duration.seconds(29),
    });
    setsTable.grantReadWriteData(generateSetHandler);
    questionBankTable.grantReadWriteData(generateSetHandler);
    indexBucket.grantRead(generateSetHandler, 'topic-index/*');
    if (jevDecisions) typesafeKey.grantRead(generateSetHandler);
    generateSetHandler.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [
        `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${textModelId}`,
        `arn:aws:bedrock:*::foundation-model/${textModelId.replace(/^us\./, '')}`,
        `arn:aws:bedrock:${this.region}::foundation-model/${embeddingModelId}`,
      ],
    }));
    for (const [id, metric, threshold] of [
      ['GenerateErrorsAlarm', generateSetHandler.metricErrors({ period: cdk.Duration.minutes(5) }), 5],
      ['GenerateSlowAlarm', generateSetHandler.metricDuration({ period: cdk.Duration.minutes(5), statistic: 'p90' }), 25_000],
    ] as const) {
      new cloudwatch.Alarm(this, id, {
        metric, threshold, evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    }

    const reportQuestionHandler = new lambdaNodejs.NodejsFunction(this, 'ReportQuestionHandler', {
      ...commonLambdaProps,
      environment: { ...commonLambdaProps.environment, QUESTION_BANK_TABLE: questionBankTable.tableName },
      entry: path.join(__dirname, '../lambda/sets/report.ts'),
      handler: 'handler',
    });
    questionBankTable.grantReadWriteData(reportQuestionHandler);

    // ── Lambda — Host Game ──────────────────────────────────────────────────
    const hostGameHandler = new lambdaNodejs.NodejsFunction(this, 'HostGameHandler', {
      ...commonLambdaProps,
      entry: path.join(__dirname, '../lambda/game/hostGame.ts'),
      handler: 'handler',
      ...(isolatedTest ? {} : { functionName: 'JeopardyHostGame' }),
    });
    setsTable.grantReadData(hostGameHandler);
    gamesTable.grantReadWriteData(hostGameHandler);

    // ── Lambda — WebSocket Connect ──────────────────────────────────────────
    const wsConnectHandler = new lambdaNodejs.NodejsFunction(this, 'WsConnectHandler', {
      ...commonLambdaProps,
      environment: { ...commonLambdaProps.environment, QUICK_GAME_ENABLED: String(quickGameEnabled),
        QUESTION_BANK_TABLE: questionBankTable.tableName },
      entry: path.join(__dirname, '../lambda/websocket/connect.ts'),
      handler: 'handler',
      ...(isolatedTest ? {} : { functionName: 'JeopardyWsConnect' }),
    });
    gamesTable.grantReadWriteData(wsConnectHandler);

    // ── Lambda — WebSocket Disconnect ───────────────────────────────────────
    const wsDisconnectHandler = new lambdaNodejs.NodejsFunction(this, 'WsDisconnectHandler', {
      ...commonLambdaProps,
      environment: { ...commonLambdaProps.environment, QUICK_GAME_ENABLED: String(quickGameEnabled),
        QUESTION_BANK_TABLE: questionBankTable.tableName },
      entry: path.join(__dirname, '../lambda/websocket/disconnect.ts'),
      handler: 'handler',
      ...(isolatedTest ? {} : { functionName: 'JeopardyWsDisconnect' }),
    });
    gamesTable.grantReadWriteData(wsDisconnectHandler);

    // ── Lambda — WebSocket Message ──────────────────────────────────────────
    const wsMsgHandler = new lambdaNodejs.NodejsFunction(this, 'WsMsgHandler', {
      ...commonLambdaProps,
      environment: { ...commonLambdaProps.environment, QUICK_GAME_ENABLED: String(quickGameEnabled),
        QUESTION_BANK_TABLE: questionBankTable.tableName, INDEX_BUCKET: indexBucket.bucketName,
        ...(quickGameEnabled ? { ANSWER_JUDGE_MODEL_ID: textModelId, ...jevEnvironment } : {}) },
      // Quick games load the in-memory topic index to build boards.
      ...(quickGameEnabled ? { memorySize: 1769 } : {}),
      entry: path.join(__dirname, '../lambda/websocket/message.ts'),
      handler: 'handler',
      ...(isolatedTest ? {} : { functionName: 'JeopardyWsMessage' }),
      timeout: cdk.Duration.seconds(29),
    });
    gamesTable.grantReadWriteData(wsMsgHandler);
    if (quickGameEnabled) {
      questionBankTable.grantReadWriteData(wsConnectHandler);
      questionBankTable.grantReadWriteData(wsDisconnectHandler);
      questionBankTable.grantReadWriteData(wsMsgHandler);
      indexBucket.grantRead(wsMsgHandler, 'topic-index/*');
      if (jevDecisions) typesafeKey.grantRead(wsMsgHandler);
      // AI fallback for answers the deterministic matcher rejects.
      wsMsgHandler.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${textModelId}`,
          `arn:aws:bedrock:*::foundation-model/${textModelId.replace(/^us\./, '')}`,
        ],
      }));
    }

    const deadlineFailures = new sqs.Queue(this, 'QuickDeadlineFailures', {
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    const deadlineQueue = new sqs.Queue(this, 'QuickDeadlineQueue', {
      visibilityTimeout: cdk.Duration.seconds(120),
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: { queue: deadlineFailures, maxReceiveCount: 5 },
    });
    const streamFailures = new sqs.Queue(this, 'QuickStreamFailures', {
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    const deadlineStreamHandler = new lambdaNodejs.NodejsFunction(this, 'QuickDeadlineStreamHandler', {
      ...commonLambdaProps,
      entry: path.join(__dirname, '../lambda/game/quick-deadline-stream.ts'),
      handler: 'handler',
      environment: { ...commonLambdaProps.environment, QUICK_DEADLINE_QUEUE_URL: deadlineQueue.queueUrl },
    });
    deadlineQueue.grantSendMessages(deadlineStreamHandler);
    deadlineStreamHandler.addEventSource(new eventSources.DynamoEventSource(gamesTable, {
      startingPosition: lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 10,
      bisectBatchOnError: true,
      retryAttempts: 5,
      onFailure: new destinations.SqsDestination(streamFailures),
    }));
    const deadlineWorker = new lambdaNodejs.NodejsFunction(this, 'QuickDeadlineWorker', {
      ...commonLambdaProps,
      entry: path.join(__dirname, '../lambda/game/quick-deadline-worker.ts'),
      handler: 'handler',
      environment: { ...commonLambdaProps.environment, QUESTION_BANK_TABLE: questionBankTable.tableName },
    });
    gamesTable.grantReadWriteData(deadlineWorker);
    questionBankTable.grantReadWriteData(deadlineWorker);
    deadlineWorker.addEventSource(new eventSources.SqsEventSource(deadlineQueue, {
      batchSize: 10, reportBatchItemFailures: true, maxConcurrency: 5,
    }));
    for (const [id, queue] of [['Deadline', deadlineFailures], ['Stream', streamFailures]] as const) {
      new cloudwatch.Alarm(this, `Quick${id}FailuresAlarm`, {
        metric: queue.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(1) }),
        threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    }

    // ── HTTP API (v2) ───────────────────────────────────────────────────────
    const httpApi = new HttpApi(this, 'HttpApi', {
      apiName: 'JeopardyHttpApi',
      corsPreflight: {
        allowOrigins: [
          ...(isolatedTest ? [] : [`https://${domainName}`]),
          'http://localhost:5173',
          'http://localhost:4173',
        ],
        allowMethods: [CorsHttpMethod.ANY],
        allowHeaders: ['Authorization', 'Content-Type'],
        maxAge: cdk.Duration.days(1),
      },
    });

    const cognitoAuthorizer = new HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      userPoolClients: [userPoolClient],
    });

    const setsIntegration = new HttpLambdaIntegration('SetsIntegration', setsHandler);
    const generateSetIntegration = new HttpLambdaIntegration('GenerateSetIntegration', generateSetHandler);
    const hostGameIntegration = new HttpLambdaIntegration('HostGameIntegration', hostGameHandler);

    if (quickGameEnabled) {
      const quickHttpHandler = new lambdaNodejs.NodejsFunction(this, 'QuickHttpHandler', {
        ...commonLambdaProps, entry: path.join(__dirname, '../lambda/game/quick-http.ts'), handler: 'handler',
      });
      gamesTable.grantReadWriteData(quickHttpHandler);
      setsTable.grantReadData(quickHttpHandler);
      const quickHttpIntegration = new HttpLambdaIntegration('QuickHttpIntegration', quickHttpHandler);
      for (const route of ['/quick/rooms', '/quick/rooms/{roomCode}/players']) {
        httpApi.addRoutes({ path: route, methods: [HttpMethod.POST], integration: quickHttpIntegration });
      }
      httpApi.addRoutes({
        path: '/sets/{setId}/host-for-me', methods: [HttpMethod.POST],
        integration: quickHttpIntegration, authorizer: cognitoAuthorizer,
      });
    }

    let hostAudioBucket: s3.Bucket | undefined;
    if (hostVoice) {
      // Separate from the frontend bucket, whose deployment prunes anything it didn't upload.
      hostAudioBucket = new s3.Bucket(this, 'HostAudioBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
        lifecycleRules: [{ id: 'ExpireGameLines', prefix: 'host-audio/c/', expiration: cdk.Duration.days(90) }],
      });
      const elevenLabsKey = ssm.StringParameter.fromSecureStringParameterAttributes(this, 'ElevenLabsApiKey', {
        parameterName: elevenLabsKeyName,
      });
      const hostEnvironment = {
        ...commonLambdaProps.environment,
        HOST_AUDIO_BUCKET: hostAudioBucket.bucketName,
        ELEVENLABS_API_KEY_PARAMETER: elevenLabsKeyName,
        HOST_SCRIPT_MODEL_ID: textModelId,
        HOST_MONTHLY_CHARACTER_LIMIT: '75000',
        ...jevEnvironment,
      };
      const hostEntry = path.join(__dirname, '../lambda/host/handlers.ts');
      const hostPrepareHandler = new lambdaNodejs.NodejsFunction(this, 'HostPrepareHandler', {
        ...commonLambdaProps, entry: hostEntry, handler: 'prepareHandler',
        timeout: cdk.Duration.minutes(2), environment: hostEnvironment,
      });
      const hostHttpHandler = new lambdaNodejs.NodejsFunction(this, 'HostHttpHandler', {
        ...commonLambdaProps, entry: hostEntry, handler: 'httpHandler',
        timeout: cdk.Duration.seconds(20), environment: hostEnvironment,
      });
      for (const handler of [hostPrepareHandler, hostHttpHandler]) {
        gamesTable.grantReadWriteData(handler);
        hostAudioBucket.grantReadWrite(handler, 'host-audio/*');
        elevenLabsKey.grantRead(handler);
      }
      if (jevDecisions) typesafeKey.grantRead(hostPrepareHandler);
      hostPrepareHandler.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel'],
        resources: [
          `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${textModelId}`,
          `arn:aws:bedrock:*::foundation-model/${textModelId.replace(/^us\./, '')}`,
        ],
      }));
      // Only a quick room going from lobby to active (a new game or play-again) starts host preparation.
      hostPrepareHandler.addEventSource(new eventSources.DynamoEventSource(gamesTable, {
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 5,
        retryAttempts: 1,
        filters: [lambda.FilterCriteria.filter({
          eventName: lambda.FilterRule.isEqual('MODIFY'),
          dynamodb: {
            Keys: { SK: { S: lambda.FilterRule.isEqual('META') } },
            NewImage: { mode: { S: lambda.FilterRule.isEqual('quick') }, status: { S: lambda.FilterRule.isEqual('active') } },
            OldImage: { status: { S: lambda.FilterRule.isEqual('lobby') } },
          },
        })],
      }));
      const hostHttpIntegration = new HttpLambdaIntegration('HostHttpIntegration', hostHttpHandler);
      for (const route of ['/quick/rooms/{roomCode}/host', '/quick/rooms/{roomCode}/host/reveal']) {
        httpApi.addRoutes({ path: route, methods: [HttpMethod.POST], integration: hostHttpIntegration });
      }
    }

    // Sets CRUD routes (all require auth)
    const setRoutes: Array<{ path: string; method: HttpMethod }> = [
      { path: '/sets', method: HttpMethod.GET },
      { path: '/sets', method: HttpMethod.POST },
      { path: '/sets/{setId}', method: HttpMethod.GET },
      { path: '/sets/{setId}', method: HttpMethod.PUT },
      { path: '/sets/{setId}', method: HttpMethod.DELETE },
      { path: '/sets/{setId}/categories', method: HttpMethod.POST },
      { path: '/sets/{setId}/categories/{slug}', method: HttpMethod.PUT },
      { path: '/sets/{setId}/categories/{slug}', method: HttpMethod.DELETE },
    ];

    for (const route of setRoutes) {
      httpApi.addRoutes({
        path: route.path,
        methods: [route.method],
        integration: setsIntegration,
        authorizer: cognitoAuthorizer,
      });
    }

    for (const path of ['/sets/{setId}/generate-category', '/sets/{setId}/generate-board', '/sets/{setId}/categories/{slug}/generate']) {
      httpApi.addRoutes({
        path, methods: [HttpMethod.POST], integration: generateSetIntegration, authorizer: cognitoAuthorizer,
      });
    }

    httpApi.addRoutes({
      path: '/questions/report', methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration('ReportQuestionIntegration', reportQuestionHandler), authorizer: cognitoAuthorizer,
    });

    httpApi.addRoutes({
      path: '/sets/{setId}/host',
      methods: [HttpMethod.POST],
      integration: hostGameIntegration,
      authorizer: cognitoAuthorizer,
    });

    // ── WebSocket API (v2) ──────────────────────────────────────────────────
    const wsApi = new WebSocketApi(this, 'WsApi', {
      apiName: 'JeopardyWsApi',
      connectRouteOptions: {
        integration: new WebSocketLambdaIntegration('WsConnectIntegration', wsConnectHandler),
      },
      disconnectRouteOptions: {
        integration: new WebSocketLambdaIntegration('WsDisconnectIntegration', wsDisconnectHandler),
      },
      defaultRouteOptions: {
        integration: new WebSocketLambdaIntegration('WsMsgIntegration', wsMsgHandler),
      },
    });

    const wsStage = new WebSocketStage(this, 'WsStage', {
      webSocketApi: wsApi,
      stageName: 'prod',
      autoDeploy: true,
    });

    // Grant message + disconnect Lambdas permission to push to WS clients
    const wsManagePolicy = new iam.PolicyStatement({
      actions: ['execute-api:ManageConnections'],
      resources: [
        `arn:aws:execute-api:${this.region}:${this.account}:${wsApi.apiId}/${wsStage.stageName}/*`,
      ],
    });
    wsMsgHandler.addToRolePolicy(wsManagePolicy);
    wsDisconnectHandler.addToRolePolicy(wsManagePolicy);

    if (hostedZone && certificate) {
      // ── S3 Bucket — Frontend ────────────────────────────────────────────────
      const frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
        bucketName: `jeopardy-frontend-${this.account}`,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
        encryption: s3.BucketEncryption.S3_MANAGED,
      });

      // ── CloudFront — SPA + API proxy ────────────────────────────────────────
      const spaRewriteFn = new cloudfront.Function(this, 'SpaRewriteFn', {
        functionName: 'JeopardySpaRewrite',
        code: cloudfront.FunctionCode.fromInline(
          `function handler(event) {
    var uri = event.request.uri;
    if (uri.lastIndexOf('.') > uri.lastIndexOf('/')) return event.request;
    event.request.uri = '/index.html';
    return event.request;
  }`
        ),
        runtime: cloudfront.FunctionRuntime.JS_2_0,
      });

      const httpApiOriginUrl = `${httpApi.apiId}.execute-api.${this.region}.amazonaws.com`;

      const distribution = new cloudfront.Distribution(this, 'Distribution', {
        comment: `Jeopardy — ${domainName}`,
        domainNames: [domainName],
        certificate,
        defaultRootObject: 'index.html',
        httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
        priceClass: cloudfront.PriceClass.PRICE_CLASS_100,

        defaultBehavior: {
          origin: origins.S3BucketOrigin.withOriginAccessControl(frontendBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          functionAssociations: [
            {
              function: spaRewriteFn,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },

        additionalBehaviors: {
          '/api/*': {
            origin: new origins.HttpOrigin(httpApiOriginUrl, {
              protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
            }),
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          },
          ...(hostAudioBucket ? {
            '/host-audio/*': {
              origin: origins.S3BucketOrigin.withOriginAccessControl(hostAudioBucket),
              viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
              cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
            },
          } : {}),
        },
      });

      // ── Route 53 — Alias record ─────────────────────────────────────────────
      new route53.ARecord(this, 'AliasRecord', {
        zone: hostedZone,
        recordName: domainName,
        target: route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution)),
      });

      // ── Frontend deployment (builds frontend/dist into S3 + invalidates CF) ─
      new s3deploy.BucketDeployment(this, 'FrontendDeployment', {
        sources: [
          s3deploy.Source.asset(path.join(__dirname, '../frontend/dist')),
          // Read by the frontend at startup, so builds don't depend on a local .env file.
          s3deploy.Source.jsonData('config.json', {
            userPoolId: userPool.userPoolId,
            userPoolClientId: userPoolClient.userPoolClientId,
            apiUrl: httpApi.apiEndpoint,
            wsUrl: wsStage.url,
            quickGameEnabled: quickGameEnabled,
            hostVoiceEnabled: hostVoice,
          }),
        ],
        destinationBucket: frontendBucket,
        distribution,
        distributionPaths: ['/*'],
        memoryLimit: 512,
      });

      // ── Stack outputs ───────────────────────────────────────────────────────
      new cdk.CfnOutput(this, 'SiteUrl', {
        value: `https://${domainName}`,
        description: 'Frontend URL',
      });
      new cdk.CfnOutput(this, 'FrontendBucketName', {
        value: frontendBucket.bucketName,
        description: 'S3 bucket — upload frontend dist here',
      });
      new cdk.CfnOutput(this, 'CloudFrontDistributionId', {
        value: distribution.distributionId,
        description: 'CloudFront distribution ID — use for cache invalidation after deploy',
      });
    }

    new cdk.CfnOutput(this, 'HttpApiUrl', {
      value: httpApi.apiEndpoint,
      description: 'HTTP API base URL (also proxied via CloudFront at /api)',
    });
    new cdk.CfnOutput(this, 'WsApiUrl', {
      value: wsStage.url,
      description: 'WebSocket URL — connect directly from the client',
    });
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });
    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: userPoolClient.userPoolClientId,
      description: 'Cognito App Client ID',
    });
    new cdk.CfnOutput(this, 'QuestionIndexBucketName', {
      value: indexBucket.bucketName,
      description: 'S3 bucket for topic-index question bank versions',
    });
    if (hostAudioBucket) {
      new cdk.CfnOutput(this, 'HostAudioBucketName', {
        value: hostAudioBucket.bucketName,
        description: 'S3 bucket for voiced host audio; bin/host-library.ts publishes the line library here',
      });
    }
    if (isolatedTest) {
      new cdk.CfnOutput(this, 'QuestionBankTableName', { value: questionBankTable.tableName });
      new cdk.CfnOutput(this, 'GamesTableName', { value: gamesTable.tableName });
      new cdk.CfnOutput(this, 'SetsTableName', { value: setsTable.tableName });
    }
  }
}
