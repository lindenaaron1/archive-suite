/** The API of the web page. API Gateway has checked the owner's sign-in before anything gets here. */
import { SSMClient } from '@aws-sdk/client-ssm';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { App } from '../core/api/app.js';
import { isOwner } from '../core/api/owner.js';
import { reply } from '../core/api/router.js';
import { logError } from '../core/context.js';
import { parameter } from '../core/store/aws.js';
import { awsTools, log } from './_aws.js';
import { answerOf, requestOf } from './_http.js';

const app = new App(awsTools());
const signIn = { issuer: process.env.SIGN_IN_ISSUER ?? '', client: process.env.SIGN_IN_CLIENT ?? '' };
/** Written by the setup as its last step. Looked up again after a minute, for a sign-in that was made new. */
const owner = parameter(new SSMClient({}), process.env.OWNER_PARAM ?? '', 60_000);

export async function handler(e: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyStructuredResultV2> {
  // A second lock: without the gateway's word about the person, and a token that is this archive's own, there is no
  // answer, whatever happens to the gateway's settings.
  let whose: string;
  try {
    whose = await owner();
  } catch (err) {
    log({ event: 'owner-unknown', ...logError(err) });
    return answerOf(reply(503, { error: 'The archive can\'t look up at the moment whose it is. Try again in a minute. If it is new, run the setup to its end first.' }));
  }
  if (!isOwner(e.requestContext.authorizer?.jwt?.claims, { ...signIn, owner: whose }, new Date())) return answerOf(reply(401, { error: 'Sign in first.' }));
  return answerOf(await app.forOwner(requestOf(e)));
}
