# Setting up Kopallo Voice

Everything here is done by clicking in the AWS and Twilio consoles. Use one AWS region for all of it: **US East (N. Virginia) us-east-1**, picked in the top-right corner of the AWS console. The Claude model ID used here (`us.anthropic.claude-haiku-5-5`) is a US inference profile, so the Lambda must run in a US region.

You need `kopallo-voice-lambda.zip`, the bundled Lambda. Either use a ready-built copy, or build it with Node.js 22 or later:

```bash
npm install
npm run zip        # makes kopallo-voice-lambda.zip (needs the zip command)
```

On Windows without `zip`, run `npm run build`, open the `dist` folder, select the files inside it (not the folder), right-click and choose **Compress to ZIP file**. `index.mjs` must sit at the top of the zip.

Keep a notes file open: you'll copy a few values (URLs, IDs) from one step into later ones. Never commit those values.

---

## Part 1: AWS

### 1. DynamoDB table (call state)

1. Open **DynamoDB** → **Tables** → **Create table**.
2. **Table name**: `kopallo-voice`. **Partition key**: `pk`, type **String**. No sort key.
3. Leave **Default settings** (on-demand capacity). Click **Create table**.
4. When it shows **Active**, open the table → **Additional settings** tab → **Time to Live (TTL)** → **Turn on**. **TTL attribute name**: `expiresAt`. Click **Turn on TTL**.

### 2. Lambda function

1. Open **Lambda** → **Functions** → **Create function** → **Author from scratch**.
2. **Function name**: `kopallo-voice`. **Runtime**: **Node.js 22.x**. **Architecture**: **arm64**.
3. Under **Change default execution role**, leave **Create a new role with basic Lambda permissions**. Click **Create function**.
4. **Code** tab → **Upload from** → **.zip file** → choose `kopallo-voice-lambda.zip` → **Save**.
5. **Code** tab → scroll to **Runtime settings** → **Edit** → **Handler**: `index.handler` → **Save**.
6. **Configuration** tab → **General configuration** → **Edit**: **Memory** `1024` MB, **Timeout** `2` min `0` sec → **Save**.

### 3. Function URL (Twilio's webhooks)

1. **Configuration** → **Function URL** → **Create function URL**.
2. **Auth type**: **NONE** (Twilio can't sign AWS requests; the code checks Twilio's own signature on every request instead).
3. Leave **Configure cross-origin resource sharing (CORS)** unticked. The code sends its own CORS headers for your website only.
4. **Save**. Copy the **Function URL** into your notes without the trailing `/`. This is `PUBLIC_BASE_URL`.

### 4. API Gateway WebSocket (the live call)

1. Open **API Gateway** → **Create API** → **WebSocket API** → **Build**.
2. **API name**: `kopallo-voice-ws`. **Route selection expression**: `request.body.action`. Click **Next**.
3. **Add routes**: click **Add $connect route**, **Add $disconnect route** and **Add $default route**. Click **Next**.
4. For each of the three routes, **Integration type** **Lambda**, function `kopallo-voice`. Click **Next**.
5. **Stage name**: `prod`. Click **Next** → **Create and deploy**.
6. Open **Stages** → **prod**. Copy the **WebSocket URL** (starts with `wss://`, ends with `/prod`). This is `WS_URL`.
7. On the API's main page, note the **API ID** (about 10 letters and numbers). You need it in step 5.

### 5. Permissions for the Lambda

1. Lambda → `kopallo-voice` → **Configuration** → **Permissions** → click the **Role name** (opens IAM).
2. **Add permissions** → **Create inline policy** → **JSON** tab. Paste this, replacing `ACCOUNT_ID` (your 12-digit account number, top-right menu) and `API_ID`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "Claude",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:us-east-1:ACCOUNT_ID:inference-profile/us.anthropic.claude-haiku-5-5",
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-5-5*"
      ]
    },
    {
      "Sid": "CallState",
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT_ID:table/kopallo-voice"
    },
    {
      "Sid": "TalkToCalls",
      "Effect": "Allow",
      "Action": "execute-api:ManageConnections",
      "Resource": "arn:aws:execute-api:us-east-1:ACCOUNT_ID:API_ID/prod/POST/@connections/*"
    },
    {
      "Sid": "PhotoJobs",
      "Effect": "Allow",
      "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT_ID:function:kopallo-voice"
    }
  ]
}
```

3. **Next** → **Policy name**: `kopallo-voice-access` → **Create policy**.

### 6. Claude on Bedrock

Your Kopallo app already calls Claude on Bedrock, so this account probably has model access. To check: **Amazon Bedrock** → **Model catalog** → **Claude Haiku 5.5**. If it asks for use-case details or to accept terms, that form is yours to fill in.

If the first call fails with an access error about the AWS Marketplace, Bedrock needs a one-time subscription to the model: open the model in the catalog and try it once in the **Playground**, which starts it.

---

## Part 2: Twilio

ConversationRelay doesn't work on trial accounts, so these steps come after you've upgraded the account and accepted Twilio's Predictive and Generative AI/ML Features Addendum, which the Console asks for before ConversationRelay can be used. Both are your decisions.

### 7. Secrets and settings on the Lambda

Lambda → `kopallo-voice` → **Configuration** → **Environment variables** → **Edit** → add each:

| Key | Value |
|---|---|
| `TWILIO_ACCOUNT_SID` | Account SID (Twilio Console home, starts `AC`) |
| `TWILIO_AUTH_TOKEN` | Auth Token (Console home, click **Show**) |
| `PUBLIC_BASE_URL` | Function URL from step 3, no trailing `/` |
| `WS_URL` | WebSocket URL from step 4 |
| `TABLE_NAME` | `kopallo-voice` |
| `CALLER_HASH_SECRET` | 40 or more random characters (a password manager's generator works) |

Optional ones, with their defaults, are in `.env.example`. **Save**.

### 8. Phone number

1. Twilio Console → **Phone Numbers** → **Manage** → **Buy a number**. Country **United States**, tick **Voice**, **SMS** and **MMS**. Buying costs money each month, so it's your call when.
2. **Phone Numbers** → **Manage** → **Active numbers** → your number.
3. **Voice Configuration** → **A call comes in**: **Webhook**, URL `PUBLIC_BASE_URL/voice`, **HTTP POST**.
4. **Messaging Configuration** → **A message comes in**: **Webhook**, URL `PUBLIC_BASE_URL/sms`, **HTTP POST**.
5. **Save configuration**.

Call the number. You should hear "Hi, I'm Kopallo, your maths homework buddy...". If not, see **Troubleshooting**.

### 8b. A South African number as well (optional)

One Lambda answers both numbers; only the greeting changes. South African numbers can't take MMS photos, so the tutor offers photos only on numbers you list.

1. Twilio Console → **Phone Numbers** → **Regulatory Compliance** → **Bundles** → **Create a Regulatory Bundle**. Country **South Africa**, number type **Local**, end user **Individual**.
2. Upload what Twilio's South Africa page asks for: a government ID with your photo, full name and ID number, and a proof of address (municipal bill, phone statement, retailer account, TV licence or vehicle licence) inside the area of the number's prefix. A PO Box isn't accepted. Submitting the bundle is yours to do; Twilio reviews it before you can buy.
3. Once approved: **Buy a number**, Country **South Africa**, **Local**, tick **Voice**. It costs money each month.
4. Point its **A call comes in** at `PUBLIC_BASE_URL/voice`, **HTTP POST**, the same as the US number. Leave messaging off.
5. Lambda → **Configuration** → **Environment variables** → add `PHOTO_TEXT_NUMBERS` = your US number in `+1...` form. Callers on any other number (the South African one) hear no photo offer, and the tutor knows not to suggest one. Website callers are always offered the page's photo upload.

Use the US number in the Devpost submission: judges can ring it from the US for the price of a local call.

### 9. Browser calling (the Call Kopallo button)

Optional, but it lets judges and learners outside the US call free from a browser and send photos.

1. **Voice** → **TwiML Apps** → **Create new TwiML App**. **Friendly name**: `Kopallo web`. **Voice Request URL**: `PUBLIC_BASE_URL/voice`, **HTTP POST**. **Save**, then copy its SID (starts `AP`).
2. **Account** menu → **API keys & tokens** → **Create API key**. **Friendly name**: `kopallo-voice`, **Key type**: **Standard**. Copy the **SID** (starts `SK`) and **Secret** now: the secret is shown once.
3. Add to the Lambda's environment variables:

| Key | Value |
|---|---|
| `TWILIO_API_KEY_SID` | the `SK…` SID |
| `TWILIO_API_KEY_SECRET` | the secret |
| `TWIML_APP_SID` | the `AP…` SID |
| `TOKEN_ACCESS_CODE` | a code you give judges and testers |
| `ALLOWED_ORIGIN` | your Kopallo site, e.g. `https://main.xxxxx.amplifyapp.com` (no trailing `/`) |

4. On the website: copy `web/KopalloCallButton.tsx` into the main Kopallo repo (for example `src/components/KopalloCallButton.tsx`), add `@twilio/voice-sdk` to its dependencies, put `<KopalloCallButton />` on the page you choose, and in **Amplify** → your app → **Hosting** → **Environment variables** set `NEXT_PUBLIC_KOPALLO_VOICE_TOKEN_URL` to `PUBLIC_BASE_URL/token`. Redeploy.

### 10. Callbacks, booking by text, memory and recap texts (optional)

These four features are off until you set them up. Each step that spends money or sends anything is yours to switch on.

- **Missed-call callback**: a learner rings the South African number, Kopallo refuses the call (so it costs them no airtime) and rings them back 5 minutes later.
- **Booked callback**: on any call the learner can say "call me back tomorrow at 4", and Kopallo rings them then. Between 07:00 and 20:00 their time, up to 14 days ahead.
- **Booking by text**: a learner texts the US number "call me in 10 minutes" or "call me tomorrow at 4pm"; Kopallo texts back to confirm and rings them then. Texting "cancel my call" cancels it.
- **Memory**: with the learner's yes, Kopallo keeps up to 3 short maths notes for 30 days and starts their next call with a warm-up on one. "Forget me" deletes them at once.
- **Recap text**: with the learner's yes, Kopallo texts the mistake to watch and one practice question when the call ends.

Memory needs only `MEMORY_DAYS` (step 10e). Callbacks need steps 10a to 10e.

#### 10a. A role that lets the scheduler start Kopallo

1. Lambda → `kopallo-voice` → **Function overview** → copy the **Function ARN** (starts `arn:aws:lambda:`).
2. **IAM** → **Roles** → **Create role** → **Custom trust policy**. Paste, replacing `ACCOUNT_ID`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "Service": "scheduler.amazonaws.com" },
      "Action": "sts:AssumeRole",
      "Condition": { "StringEquals": { "aws:SourceAccount": "ACCOUNT_ID" } }
    }
  ]
}
```

3. **Next** → **Next** (no permissions yet) → **Role name**: `kopallo-scheduler` → **Create role**.
4. Open `kopallo-scheduler` → **Add permissions** → **Create inline policy** → **JSON**. Paste, replacing `ACCOUNT_ID`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "lambda:InvokeFunction",
      "Resource": "arn:aws:lambda:us-east-1:ACCOUNT_ID:function:kopallo-voice"
    }
  ]
}
```

5. **Next** → **Policy name**: `start-kopallo-voice` → **Create policy**. Copy the role's **ARN** from its summary.

#### 10b. Let Kopallo book and cancel schedules

1. Lambda → **Configuration** → **Permissions** → **Role name** → open `kopallo-voice-access` → **Edit** → **JSON**.
2. Add these two statements inside `"Statement": [ ... ]`, after the `PhotoJobs` one (put a comma after its closing `}`), replacing `ACCOUNT_ID`:

```json
    {
      "Sid": "Callbacks",
      "Effect": "Allow",
      "Action": ["scheduler:CreateSchedule", "scheduler:DeleteSchedule"],
      "Resource": "arn:aws:scheduler:us-east-1:ACCOUNT_ID:schedule/default/kopallo-cb-*"
    },
    {
      "Sid": "HandRoleToScheduler",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::ACCOUNT_ID:role/kopallo-scheduler",
      "Condition": { "StringEquals": { "iam:PassedToService": "scheduler.amazonaws.com" } }
    }
```

3. **Next** → **Save changes**.

#### 10c. Only ring and text the US and South Africa

This stops anyone using Kopallo to ring expensive numbers abroad. The code already refuses South African landlines, premium numbers and the Caribbean +1 islands; this is a second lock.

1. Twilio Console → **Voice** → **Settings** → **Geo permissions**: tick only **South Africa** and **United States & Canada**. **Save**.
2. **Messaging** → **Settings** → **Geo permissions**: the same two. **Save**.

#### 10d. Texts to US phones need registration

US carriers block texts from an unregistered US number to US phones. To send the booking replies and recaps to US phones, register the US number for A2P 10DLC (Twilio Console → **Messaging** → **Regulatory compliance**; the Sole Proprietor option fits one person) or use a verified toll-free number. Both cost money and take days to approve, so they're your call. Without it, a learner who texts "call me in 10 minutes" still gets the call; only the text reply and recap texts to US phones don't arrive. Texts to South African phones don't need it.

#### 10e. Settings on the Lambda

Lambda → **Configuration** → **Environment variables** → **Edit** → add:

| Key | Value |
|---|---|
| `CALLBACK_LINES` | Both numbers, e.g. `+15551234567,+27101234567` |
| `MISSED_CALL_LINES` | The South African number only |
| `SCHEDULER_ROLE_ARN` | The `kopallo-scheduler` role ARN from 10a |
| `CALLBACK_TARGET_ARN` | The Function ARN from 10a |
| `MEMORY_DAYS` | `30` (or `0` to turn memory off) |
| `RECAP_FROM` | The US number (leave unset to turn recap texts off) |

The other callback settings, with their defaults, are in `.env.example`.

**Save**. Then make sure the US number's **A message comes in** points at `PUBLIC_BASE_URL/sms` (step 8). The South African number keeps `PUBLIC_BASE_URL/voice`; Kopallo knows from `MISSED_CALL_LINES` to refuse and ring back.

**Try it:** ring the South African number from a South African cellphone and hang up when it sounds busy; Kopallo should ring within about 5 minutes. On a US call, say "can you call me back in 20 minutes?". Text the US number "call me in 2 minutes".

---

## Troubleshooting

Logs: Lambda → `kopallo-voice` → **Monitor** → **View CloudWatch logs**. Each line is JSON with an `event` name.

| You see | Likely cause |
|---|---|
| Call says "an application error has occurred" | `/voice` returned 403: wrong `TWILIO_AUTH_TOKEN`, or the webhook URL in Twilio differs from `PUBLIC_BASE_URL/voice` (check for a trailing `/`). |
| `ws_refused` with `bad_signature`, Twilio error 64102 | `WS_URL` differs from the URL in the TwiML, or has a trailing `/`. |
| Greeting plays, then silence | Look for `turn_model_error`: Bedrock access, the IAM policy, or the region. |
| `unhandled_error` with `Missing required environment variable` | Add that variable in step 7. |
| Photos are ignored | The texting phone isn't US or Canadian, the number isn't in `PHOTO_TEXT_NUMBERS`, or `MAX_PHOTOS_PER_CALL` was reached. |
| Tool errors mentioning `eager_input_streaming` | Set `EAGER_TOOL_STREAMING` to `false`. |
| `missed_call_answered` | No callback could be booked: the caller's number isn't a South African cellphone or US number, a daily callback limit was reached, or `callback_schedule_failed` shows a scheduler permission problem (10a, 10b). |
| `callback_placed`, but no ring | Twilio refused the call: check **Monitor** → **Logs** → **Calls** in Twilio, and the Geo permissions in 10c. |
| `callback_machine` | Voicemail picked up, so Kopallo hung up. |
| Text booking gets no reply on a US phone | The US number isn't registered for texting yet (10d). The call should still come. |

## Adding the physics checker

`src/shared/verify/` holds the maths checker only. To check physics working too, copy `src/lib/verify/check.ts` and `physics.ts` from the main Kopallo repo into `src/shared/verify/`, and in `src/tutor/prompt.ts` change `runCheck` to call `checkWorking` from `check.ts` instead of `checkSteps`.

## What it costs (rough)

- Twilio numbers: US local $1.15 a month; South African local $1.50 a month.
- Twilio per call minute: ConversationRelay $0.07, plus $0.0085 on the US number, $0.0107 on the South African number, or $0.004 from the website button.
- Callbacks are calls Kopallo pays for: about $0.05 a minute from the South African number to a South African cellphone, about $0.014 a minute from the US number to a US phone, plus ConversationRelay's $0.07. Answering-machine detection adds $0.0075 per callback.
- Texts: a recap to a South African cellphone is about $0.14 per part (a recap is one or two parts). Texts to US phones are under a cent each plus carrier fees, after registration (10d).
- AWS: Lambda, API Gateway, DynamoDB and EventBridge Scheduler are cents for a hackathon's worth of calls; Claude Haiku 5.5 is a fraction of a cent per reply.

Set a billing alarm in both consoles before sharing the number.
