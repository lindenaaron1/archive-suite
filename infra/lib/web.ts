import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { pageHeaders } from '../../core/client/headers.js';
import type { ApiStack } from './api.js';
import type { Shared } from './function.js';
import { names } from './options.js';

/** Addresses inside the page, such as /connections/abc, open the page itself. */
const PAGE = `function handler(event) {
  var r = event.request;
  if (r.uri.slice(r.uri.lastIndexOf('/')).indexOf('.') === -1) r.uri = '/index.html';
  return r;
}`;

/** The one public address: the page, and behind it the API. */
export class WebStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { readonly shared: Shared; readonly api: ApiStack }) {
    super(scope, id, props);
    const { shared, api } = props;
    const { storage } = shared;

    // Filled by the setup. It holds nothing but the page.
    const pages = new s3.Bucket(this, 'Pages', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true, minimumTLSVersion: 1.2, objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED, removalPolicy: RemovalPolicy.DESTROY });

    // These names have to be the only ones in the whole account, in every region.
    const only = (what: string) => `${names(shared.options).functions}${shared.options.region}-${what}`;
    const at = (b: IBucket) => `https://${b.bucketName}.s3.${this.region}.${this.urlSuffix}`;
    const h = pageHeaders({ files: [at(storage.archive), at(storage.intake), at(storage.index)], signIn: [`https://cognito-idp.${this.region}.${this.urlSuffix}`] });
    const headers = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      responseHeadersPolicyName: only('page'),
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: h['content-security-policy'], override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
      },
      customHeadersBehavior: { customHeaders: ['permissions-policy', 'cross-origin-opener-policy'].map((header) => ({ header, value: h[header], override: true })) },
    });

    // What the API and the doors answer is data. A browser that is shown it runs nothing of it and puts it in no frame.
    const dataHeaders = new cloudfront.ResponseHeadersPolicy(this, 'DataHeaders', {
      responseHeadersPolicyName: only('data'),
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: "default-src 'none'; frame-ancestors 'none'", override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
      },
    });

    const behind: cloudfront.BehaviorOptions = {
      origin: new HttpOrigin(api.host, { protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY, originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2], readTimeout: Duration.seconds(30) }),
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: dataHeaders,
    };
    const site = new cloudfront.Distribution(this, 'Site', {
      comment: `Archive Suite ${shared.options.name}`,
      defaultRootObject: 'index.html',
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(pages, { originAccessControl: new cloudfront.S3OriginAccessControl(this, 'PagesAccess', { originAccessControlName: only('pages') }) }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        functionAssociations: [{ eventType: cloudfront.FunctionEventType.VIEWER_REQUEST, function: new cloudfront.Function(this, 'OnePage', { code: cloudfront.FunctionCode.fromInline(PAGE), runtime: cloudfront.FunctionRuntime.JS_2_0 }) }],
      },
      additionalBehaviors: Object.fromEntries(['/api/*', '/hook/*', '/device/*', '/signin/return'].map((p) => [p, behind])),
    });

    const address = `https://${site.distributionDomainName}`;
    new ssm.StringParameter(this, 'Address', { parameterName: names(shared.options).address, description: 'Archive Suite: the address of the page', stringValue: address });
    new ssm.StringParameter(this, 'SiteId', { parameterName: names(shared.options).site, description: 'Archive Suite: the distribution of the page in CloudFront', stringValue: site.distributionId });
    new CfnOutput(this, 'PageAddress', { value: address });
    new CfnOutput(this, 'PagesBucket', { value: pages.bucketName });
  }
}
