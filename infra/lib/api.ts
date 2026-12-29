import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { makeFunction, type Shared } from './function.js';
import { names } from './options.js';

/** The owner hears of more than this in an hour. A busy archive with ten services and a phone has a few hundred. */
const MANY_REQUESTS = 20_000;
/**
 * AWS counts each 512 KB of a request as a request of its own. So this much in an hour costs about as much as the many
 * requests above, and a few thousand large ones are enough for it. Large files don't come this way: they go to S3.
 */
const MANY_GB = 10;
/**
 * What such a flood costs, with the prices of US East: 20,000 small requests an hour are 15 million a month, $15 for the
 * gateway and $10 for the function and the logs. The most the limits below let through on the open addresses are 104 million
 * a month of 4.5 MB each, which AWS counts as 933 million: $870 for the gateway and about $150 for the rest.
 */
const COST = 'If it goes on like this, it costs about $25 a month. The more and the larger they are, the more it costs, up to about $1,000 a month; the limits of this program stop the rest.';

/** What the page, the phones and the services talk to. */
export class ApiStack extends Stack {
  /** Without https:// in front. */
  readonly host: string;

  constructor(scope: Construct, id: string, props: StackProps & { readonly shared: Shared }) {
    super(scope, id, props);
    const { shared } = props;
    const { core } = shared;

    const api = makeFunction(this, 'api', shared, {
      memory: 1769, // one whole processor: a search over a large archive answers sooner
      timeout: Duration.seconds(29),
      storage: 10_240, // the search keeps its copies of the index there
      rights: {
        // write: a number that is left out, on the page or for a new phone, is written down in the archive too.
        archive: { read: ['items'], write: ['items'] },
        // hooks, intake: taking a connection away takes the webhook requests that still wait with it, and its folder.
        intake: { read: ['uploads'], write: ['uploads'], remove: ['uploads', 'hooks', 'intake'] },
        index: { read: ['search', 'text', 'exports'] },
        // make: only here. What copies must never bring back the keys of a connection that was removed meanwhile.
        secrets: { read: ['connection'], write: ['connection', 'device'], make: ['connection', 'device'], remove: ['connection', 'device'] },
        start: ['capture', 'capture-browser', 'work'],
        notify: true,
        owner: true,
      },
    });
    // What the function itself compares a token with, after the gateway has checked it.
    api.addEnvironment('SIGN_IN_ISSUER', `https://cognito-idp.${this.region}.amazonaws.com/${core.pool.userPoolId}`);
    api.addEnvironment('SIGN_IN_CLIENT', core.client.userPoolClientId);
    const hook = makeFunction(this, 'hook', shared, {
      memory: 1024,
      timeout: Duration.seconds(29),
      rights: {
        archive: { read: ['items'], write: ['items'] },
        // hooks: a webhook request is kept as it came; the copying reads it afterwards. This function can't read it back.
        intake: { read: ['device'], write: ['device', 'hooks'], remove: ['device'] },
        secrets: { read: ['connection', 'device'], write: ['connection'] },
        // work: items of a phone or computer with files too large for the time of this function.
        start: ['capture', 'index', 'work'],
        notify: true,
      },
    });

    const http = new apigw.HttpApi(this, 'Http', { apiName: `${names(shared.options).functions}api`, createDefaultStage: false });
    const access = new logs.LogGroup(this, 'Requests', { retention: logs.RetentionDays.THREE_MONTHS, removalPolicy: RemovalPolicy.DESTROY });
    const stage = new apigw.HttpStage(this, 'Stage', { httpApi: http, stageName: '$default', autoDeploy: true, throttle: { rateLimit: 50, burstLimit: 100 } });
    const cfnStage = stage.node.defaultChild as apigw.CfnStage;
    // The kind of address and the answer; never an address itself, a header or a query.
    cfnStage.accessLogSettings = { destinationArn: access.logGroupArn, format: JSON.stringify({ at: '$context.requestTime', route: '$context.routeKey', status: '$context.status', ms: '$context.responseLatency', refused: '$context.authorizer.error' }) };

    const owner = new HttpUserPoolAuthorizer('Owner', core.pool, { userPoolClients: [core.client] });
    http.addRoutes({ path: '/api/{proxy+}', methods: [apigw.HttpMethod.ANY], integration: new HttpLambdaIntegration('Api', api), authorizer: owner });
    const open = new HttpLambdaIntegration('Hook', hook);
    // The addresses without a sign-in have lower limits of their own, so that a flood on one of them can't use up the
    // limit of the whole stage and shut the owner out of the page.
    const limits: Record<string, { ThrottlingRateLimit: number; ThrottlingBurstLimit: number }> = {};
    for (const [path, method, rate] of [['/api/health', apigw.HttpMethod.GET, 5], ['/signin/return', apigw.HttpMethod.GET, 5], ['/hook/{proxy+}', apigw.HttpMethod.ANY, 20], ['/device/{proxy+}', apigw.HttpMethod.ANY, 20]] as const) {
      const [route] = http.addRoutes({ path, methods: [method], integration: open });
      limits[`${method} ${path}`] = { ThrottlingRateLimit: rate, ThrottlingBurstLimit: rate * 2 };
      // The stage can only name a route that is there already.
      cfnStage.node.addDependency(route);
    }
    cfnStage.routeSettings = limits;

    // Anybody can send requests to an open address. The limits keep them few, and each one still costs a little.
    const hour = { period: Duration.hours(1), statistic: 'Sum' };
    for (const [name, what, metric, threshold] of [
      ['ManyRequests', `more than ${MANY_REQUESTS.toLocaleString('en-US')} requests`, http.metricCount(hour), MANY_REQUESTS],
      ['ManyBytes', `requests with more than ${MANY_GB} GB`, http.metricDataProcessed(hour), MANY_GB * 1e9],
    ] as const) {
      new cloudwatch.Alarm(this, name, {
        alarmDescription: `Archive Suite: ${what} came in one hour. ${COST} A service or phone of yours that sends a lot shows on the page under Connections. If it is none of them, somebody unknown is sending; nothing of the archive is open to them. The log group "Requests" of the stack ${this.stackName} shows which kind of address they use.`,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new SnsAction(core.topic));
    }

    this.host = Fn.join('.', [http.apiId, 'execute-api', this.region, this.urlSuffix]);
    new CfnOutput(this, 'ApiHost', { value: this.host });
  }
}
