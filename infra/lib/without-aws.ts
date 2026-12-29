import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * The environment for a command that must not find any AWS sign-in on this computer. `CDK_HOME` stays: it names the
 * folder where CDK keeps its notes, and no sign-in is kept there.
 */
export function withoutAws(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const nothing = path.join(tmpdir(), 'archive-suite', 'there-is-no-such-file');
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => k === 'CDK_HOME' || !/^(AWS|CDK)_/i.test(k))), AWS_CONFIG_FILE: nothing, AWS_SHARED_CREDENTIALS_FILE: nothing, AWS_EC2_METADATA_DISABLED: 'true', CDK_DISABLE_CLI_TELEMETRY: 'true' };
}
