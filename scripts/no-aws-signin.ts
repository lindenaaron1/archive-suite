/** No test ever reaches AWS: every way the AWS code finds a sign-in is taken away before a test file runs. */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const nothing = join(tmpdir(), 'archive-suite-tests', 'there-is-no-such-file');
process.env.AWS_CONFIG_FILE = nothing;
process.env.AWS_SHARED_CREDENTIALS_FILE = nothing;
process.env.AWS_EC2_METADATA_DISABLED = 'true';
for (const name of Object.keys(process.env)) if (/^AWS_(PROFILE|DEFAULT_PROFILE|ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN|WEB_IDENTITY_TOKEN_FILE|ROLE_ARN|CONTAINER_.*)$/i.test(name)) delete process.env[name];
