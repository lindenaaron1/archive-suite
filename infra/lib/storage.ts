import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { names, type Options } from './options.js';

/** Where everything lies: the archive itself, the place where files arrive, the search index and the catalogue. */
export class StorageStack extends Stack {
  readonly archive: s3.IBucket;
  readonly intake: s3.Bucket;
  readonly index: s3.Bucket;
  readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: StackProps & { readonly options: Options }) {
    super(scope, id, props);
    const { options } = props;
    const isPrivate = { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true, minimumTLSVersion: 1.2, objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED };

    // The archive. Every version is kept, nothing in it ever runs out, and it stays when the program is removed. The program
    // has no right to delete here. The owner of the account can, unless they chose the lock: the setup itself puts that on the
    // bucket (steps.ts), also on one of an earlier setup, and CloudFormation knows nothing of it.
    if (options.archiveBucket) this.archive = s3.Bucket.fromBucketName(this, 'Archive', options.archiveBucket);
    else {
      const made = new s3.Bucket(this, 'Archive', {
        ...isPrivate,
        versioned: true,
        // Only a first setup that fails takes its bucket back, which is empty then.
        removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
        // Only parts of uploads that never became a file; no lifecycle rule touches a stored file.
        lifecycleRules: [{ id: 'unfinished-parts', abortIncompleteMultipartUploadAfter: Duration.days(7) }],
        // Files are opened through addresses that are signed for one file and 15 minutes.
        cors: [{ allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD], allowedOrigins: ['*'], allowedHeaders: ['range'], exposedHeaders: ['etag', 'content-length', 'content-range'], maxAge: 3600 }],
      });
      // The rule that refuses requests without TLS stays with the bucket.
      made.policy!.applyRemovalPolicy(RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE);
      this.archive = made;
    }

    // Files wait here until they are in the archive. What services and people put into intake/ is never cleared by time.
    this.intake = new s3.Bucket(this, 'Intake', {
      ...isPrivate,
      removalPolicy: RemovalPolicy.DESTROY,
      lifecycleRules: [
        { id: 'uploads-nobody-kept', prefix: 'uploads/', expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) },
        { id: 'device-files-without-a-message', prefix: 'device/', expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) },
        { id: 'mail-for-nobody', prefix: 'mail-unknown/', expiration: Duration.days(30) },
        { id: 'unfinished-parts', prefix: 'intake/', abortIncompleteMultipartUploadAfter: Duration.days(7) },
      ],
      cors: [{ allowedMethods: [s3.HttpMethods.PUT], allowedOrigins: ['*'], allowedHeaders: ['content-type'], exposedHeaders: ['etag'], maxAge: 3600 }],
    });
    // Says to EventBridge when a file arrives.
    (this.intake.node.defaultChild as s3.CfnBucket).addPropertyOverride('NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled', true);
    if (options.mailDomain) {
      this.intake.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'JournalMail',
          principals: [new iam.ServicePrincipal('ses.amazonaws.com')],
          actions: ['s3:PutObject'],
          resources: [this.intake.arnForObjects('mail/*')],
          conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'ses', resource: 'receipt-rule-set', resourceName: '*' }) } },
        }),
      );
    }

    // Can be made again from the archive at any time.
    this.index = new s3.Bucket(this, 'Index', {
      ...isPrivate,
      removalPolicy: RemovalPolicy.DESTROY,
      lifecycleRules: [
        { id: 'old-zip-files', prefix: 'exports/', expiration: Duration.days(14) },
        { id: 'unfinished-parts', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });

    this.table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'expires',
      // `npm run remove` switches this off first.
      deletionProtection: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // What the person chose, so that a later setup knows it, from whichever computer. No key and no password.
    new ssm.StringParameter(this, 'Choices', { parameterName: names(options).choices, description: 'Archive Suite: what was chosen in the setup', stringValue: JSON.stringify(options), tier: ssm.ParameterTier.INTELLIGENT_TIERING });

    new CfnOutput(this, 'ArchiveBucket', { value: this.archive.bucketName, description: 'Your archive. It stays when the program is removed.' });
    new CfnOutput(this, 'ArchiveBucketFrom', { value: options.archiveBucket ? 'an earlier setup' : 'this setup' });
    new CfnOutput(this, 'IntakeBucket', { value: this.intake.bucketName });
    new CfnOutput(this, 'IndexBucket', { value: this.index.bucketName });
    new CfnOutput(this, 'TableName', { value: this.table.tableName });
  }
}
