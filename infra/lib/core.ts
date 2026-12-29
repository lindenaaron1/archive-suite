import { ArnFormat, CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { names, type Options } from './options.js';

/** The owner: their sign-in and the notices they get. */
export class CoreStack extends Stack {
  readonly topic: sns.Topic;
  readonly pool: cognito.UserPool;
  readonly client: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: StackProps & { readonly options: Options }) {
    super(scope, id, props);
    const { options } = props;

    this.topic = new sns.Topic(this, 'Notices', { displayName: 'Archive Suite', enforceSSL: true });
    this.topic.addSubscription(new EmailSubscription(options.email));
    // A topic with a policy of its own has no other rights than the ones written here. The alarms of this account and
    // region need this one to reach the owner; the functions publish with the right of their own role.
    this.topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'Alarms',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.topic.topicArn],
        conditions: { ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'cloudwatch', resource: 'alarm', resourceName: '*', arnFormat: ArnFormat.COLON_RESOURCE_NAME }) }, StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );

    this.pool = new cognito.UserPool(this, 'People', {
      userPoolName: `${names(options).functions}people`,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: false } },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: { minLength: 12, requireLowercase: true, requireUppercase: true, requireDigits: true, requireSymbols: false, tempPasswordValidity: Duration.days(7) },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,
      userInvitation: {
        emailSubject: 'Archive Suite: your first password',
        emailBody: 'Your archive is ready soon. Its address is shown at the end of the setup.<br><br>E-mail address: {username}<br>First password: {####}<br><br>It is good for seven days and for one sign-in. Then you choose your own password and set up an authenticator app.',
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.client = this.pool.addClient('Page', {
      authFlows: { userSrp: true },
      disableOAuth: true,
      generateSecret: false,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.minutes(30),
      idTokenValidity: Duration.minutes(30),
      refreshTokenValidity: Duration.hours(12),
    });
    new cognito.CfnUserPoolUser(this, 'Owner', {
      userPoolId: this.pool.userPoolId,
      username: options.email.toLowerCase(),
      desiredDeliveryMediums: ['EMAIL'],
      userAttributes: [
        { name: 'email', value: options.email.toLowerCase() },
        { name: 'email_verified', value: 'true' },
      ],
    });

    new CfnOutput(this, 'UserPoolId', { value: this.pool.userPoolId });
    new CfnOutput(this, 'ClientId', { value: this.client.userPoolClientId });
    new CfnOutput(this, 'NoticesTopic', { value: this.topic.topicArn });
  }
}
