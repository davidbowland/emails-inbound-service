# Lambdas for Emails Inbound Service

Lambda for inbound emails, which accepts emails from SES.

## Setup

The `developer` role is required to deploy this project.

### Node / NPM

1. [Node](https://nodejs.org/en/)
1. [NPM](https://www.npmjs.com/)

### AWS Credentials

To run locally, [AWS CLI](https://aws.amazon.com/cli/) is required in order to assume a role with permission to update resources. Install AWS CLI with:

```brew
brew install awscli
```

If file `~/.aws/credentials` does not exist, create it and add a default profile:

```toml
[default]
aws_access_key_id=<YOUR_ACCESS_KEY_ID>
aws_secret_access_key=<YOUR_SECRET_ACCESS_KEY>
region=us-east-1
```

If necessary, generate a [new access key ID and secret access key](https://docs.aws.amazon.com/general/latest/gr/aws-sec-cred-types.html#access-keys-and-secret-access-keys).

Add a `developer` profile to the same credentials file:

```toml
[developer]
role_arn=arn:aws:iam::<account number>:role/developer
source_profile=default
mfa_serial=<YOUR_MFA_ARN>
region=us-east-1
```

If necessary, retrieve the ARN of the primary MFA device attached to the default profile:

```bash
aws iam list-mfa-devices --query 'MFADevices[].SerialNumber' --output text
```

### SSM Parameters

This service reads two API keys from SSM Parameter Store at runtime. **They must exist before the stack is first
deployed**, or the Lambda deploys successfully and then throws on its first invocation.

| Path                     | Test sibling                  | Type         | Authenticates calls to |
| ------------------------ | ----------------------------- | ------------ | ---------------------- |
| `/emails/emails-api-key` | `/emails-test/emails-api-key` | SecureString | `emails-email-api`     |
| `/emails/queue-api-key`  | `/emails-test/queue-api-key`  | SecureString | `emails-queue-api`     |

Both live under the shared `/emails/` prefix rather than a per-repo prefix because `/emails/queue-api-key` is a
single credential consumed by both this service and `emails-email-api`; a per-repo path would leave two places to
rotate. They are provisioned by `emails-email-api/scripts/putSsmParameters.sh`, which owns every shared `/emails/*`
path — do not add a second script here that writes the same values.

To write one by hand. SSM parameters are region-scoped, so it must be created in the region the stack deploys to:

```bash
aws ssm put-parameter --type SecureString --region us-east-1 \
  --name /emails/emails-api-key --value <THE_KEY> --overwrite
```

Because the parameters are `SecureString`, deploy-time `{{resolve:ssm:…}}` substitution is permanently unavailable —
the runtime read is mandatory, not a preference.

#### Rotation

Each value is memoized per warm Lambda container and the cache never expires, so rotate in this order:

1. Write the new value to SSM.
2. Force cold starts — a no-op deploy of this stack, or touching an environment variable on the function.
3. Retire the old credential.

Retiring the old value first leaves warm containers authenticating with a key that no longer works.

## Spam Filter

Each recipient account classifies every inbound message with its own `spamFilter` settings (sensitivity, block
phrases, trusted senders, and the opt-in rule for suspicious senders), falling back to the default filter (medium
sensitivity, no phrases, no trusted senders, rule off) for accounts that have none. Classification lives in
`src/utils/spam-score.ts`; block-phrase matching lives in `src/utils/phrase-matching.ts`. `emails-email-api` keeps
identical copies of the body-part, sender-rule and settings code (`getBodyParts`, `matchesSenderRule`,
`isCaughtBySettings`) for its spam suggestions and impact check, pinned by `__tests__/unit/spam-body-vectors.json`;
change both repos together.

- A copy classified as spam is recorded in the account's `spam` folder instead of `inbox`, raises no notification,
  and is never forwarded. A forward target listed by any account that classified the message as spam is withheld
  even when another account also lists it.
- Mail that SES marks as spam or virus `FAIL` is always filed to Spam, never forwarded and never bounced.
- Trusted senders count only when authenticated: the envelope sender with SPF `PASS`, or a single From address with
  DMARC `PASS`.
- When an account's `blockSuspiciousSenders` is `true`, mail that shows both `display-name-mismatch` and `dmarc-fail`
  is spam whatever its score. Trusted senders still skip it. When only this rule caught the mail, the logged rule ids
  end with `suspicious-sender`.
- The filter reads the first 64 KB of the text part and of the HTML part. Inlined images and other very long tags are
  dropped from the HTML first, so the text after them is read.
- If classification throws, the copy is filed to Spam rather than lost.

Each email is registered with a `spamResult`, which `emails-email-api` stores to explain later why the mail was filed
where it was. It is computed once per message and does not depend on any account's settings:

- `ruleIds` and `score`: the content and authentication signals that fired and their total, recorded even for trusted senders. The
  `suspicious-sender` id is never included.
- `sesFail`: `true` when SES marked the mail as spam or virus `FAIL`, otherwise absent.
- `verifiedSenders`: the lowercase envelope sender with SPF `PASS`, and the single From address with DMARC `PASS`. It
  holds addresses, so it is never logged.

Verdicts come only from the SES receipt, never from the message's headers. If the result cannot be computed, a warning
is logged and the email is registered without one. Mail that is bounced has none either, since it is never classified.

`emails-email-api` must be deployed before this service (it stores the `folder` field, the `spamResult` and the account
`spamFilter` settings), and this service before `emails-ui`.

### Fixture Scripts

Spam fixtures in `__tests__/fixtures/spam/` are anonymized real mail; ham fixtures in `__tests__/fixtures/ham/` are
synthetic. Both scripts read one raw message from stdin, hold it in memory only, and never write message content
anywhere else:

- `scripts/anonymize-fixture.ts <output.eml> <campaign number>` — writes an anonymized fixture. Requires
  `OWNER_DOMAINS` (comma-separated owner domains) and `OWNER_NAMES` (comma-separated owner names, surname last).
  Always review the output by eye before committing it.
- `scripts/calibrate.ts [recipient domain ...]` — prints only the verdict, score and rule ids as one JSON line.
  Recipient domains come from the arguments, or from `OWNER_DOMAINS` when none are given.

## Attachments

Each attachment is stored in S3 with user metadata. `filename`, `contentType` and `contentDisposition` come from
the email, so they are percent-encoded and `encoding` is set to `uri`. To read them, use `decodeURIComponent` only
when `encoding` is `uri`. Older objects have no `encoding` and hold raw values, where a `%` is literal.

S3 limits metadata to 2 KB, so an encoded `filename` is cut to 1024 bytes and the other two to 256 bytes each. The
full filename is in the registered email and in the raw message. An attachment with no filename is not listed on the
registered email.

An attachment's id names its S3 objects and is part of its download URL. It is the attachment's `cid`, except:

- when the `cid` is missing or blank, the id is the attachment's checksum
- when the `cid` contains `/` or `%`, is `.` or `..`, or is longer than 255 bytes, the id is the lowercase hex SHA-256 of the `cid`

`emails-email-api` has a copy of this rule. Change `getAttachmentId` in `src/utils/attachments.ts`,
`__tests__/unit/attachment-id-vectors.json` and its pinned hash in both repos together.

An attachment that cannot be uploaded or copied never stops the email. The failure is logged as an error and the email
is still registered, stored, notified and forwarded. A forward leaves out an attachment that was not uploaded or could
not be copied for it. The attachment stays listed on the registered email, and the raw message in `received/` still
contains it.

When processing ends, the raw message and each attachment are deleted from `inbound/`. A delete that fails is logged as
an error, and the others still run. Logs never contain an attachment's id or `cid`, which the sender chooses. Attachment
errors carry the message id and size.

## Developing Locally

### Unit Tests

[Jest](https://jestjs.io/) tests are run automatically on commit and push. If the test coverage threshold is not met, the push will fail. See `jest.config.ts` for coverage threshold.

Manually run tests with:

```bash
npm run test
```

### Prettier / Linter

Both [Prettier](https://prettier.io/) and [ESLint](https://eslint.org/) are executed on commit. Manually prettify and lint code with:

```bash
npm run lint
```

### Deploying to Production

Deployment is handled by the GitHub Actions pipeline (`.github/workflows/pipeline.yaml`). On every push, unit tests run first. Pushes to `master` then `sam build` (esbuild, bundling the handler) and `sam package` the stack, deploy it to the testing account, and finally deploy the same packaged template to production. Feature branches instead build and deploy directly to the single shared `emails-inbound-service-test` stack (not a stack unique to the branch — concurrent feature branches overwrite whatever was deployed there previously). After a successful production deploy, a final job bumps the package version and pushes the tag.

To build and deploy manually (requires the `developer` role, see Setup above):

```bash
npm run deploy
```

## Additional Documentation

- [AWS Lambda](https://aws.amazon.com/lambda/)

- [ESLint](https://eslint.org/)

- [Jest](https://jestjs.io/)

- [Prettier](https://prettier.io/)
