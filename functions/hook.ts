/** Addresses without a person's sign-in: services, phones, the browser button. Each checks its own signature. */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { App } from '../core/api/app.js';
import { reply } from '../core/api/router.js';
import { logError } from '../core/context.js';
import { awsTools, log } from './_aws.js';
import { answerOf, requestOf } from './_http.js';

const app = new App(awsTools());

export async function handler(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return answerOf((await app.open(requestOf(e))) ?? reply(404, { error: 'There is nothing at this address.' }));
  } catch (err) {
    log({ event: 'hook-error', ...logError(err) });
    return answerOf(reply(500, { error: 'Something went wrong inside the program. Try it once more.' }));
  }
}
