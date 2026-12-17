# Setting up Kopallo Voice

Everything here is done by clicking in the AWS, Twilio and AI provider consoles. Use one AWS region for all of it: **US East (N. Virginia) us-east-1**, picked in the top-right corner of the AWS console. (If you later add the optional Bedrock route, its Claude model ID `us.anthropic.claude-haiku-5-5` is a US inference profile, which is another reason to stay in a US region.)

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
8. **Check that the Lambda lets all three routes in.** The console wizard sometimes adds the Lambda permission for `$connect` and `$disconnect` only. Without the `$default` one, the call connects and then nothing the caller says reaches Kopallo. Open Lambda → `kopallo-voice` → **Configuration** → **Permissions** → **Resource-based policy statements**. You need a statement whose source ARN ends in `/$default` (or `/*`). If it isn't there: **Add permissions** → **AWS service** → service **API Gateway**, **Statement ID** `kopallo-ws-default`, **Source ARN** `arn:aws:execute-api:us-east-1:ACCOUNT_ID:API_ID/*/$default` (your account number and the API ID from 7), **Action** `lambda:InvokeFunction` → **Save**.

If you gave the stage another name (the console sometimes suggests `production`), use that name wherever this guide says `prod`, including the policy in step 5.

### 5. Permissions for the Lambda

1. Lambda → `kopallo-voice` → **Configuration** → **Permissions** → click the **Role name** (opens IAM).
2. **Add permissions** → **Create inline policy** → **JSON** tab. Paste this, replacing `ACCOUNT_ID` (your 12-digit account number, top-right menu) and `API_ID`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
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

The same `CallState` permissions also keep the AI routes' daily counts and rest times, so nothing more is needed for the free providers.

### 6. The AI that answers (free keys)

Kopallo needs at least one of these. The most reliable is Claude Haiku 5.5 through Anthropic's API (6h), paid from about $5 of prepaid credit. Groq alone works free, but its free limits are low, so add Cerebras (6f) or OpenRouter (6b) as backups. Creating each account, and accepting its terms, is yours to do. Groq and OpenRouter need the account holder to be 18 or older; Cerebras needs 13 or the age of digital consent in your country.

#### 6a. Groq (main, free)

1. Open **console.groq.com** and sign in (Google or email). No card is needed for the free tier.
2. Left menu → **API Keys** → **Create API Key** → name it `kopallo-voice` → **Submit**. Copy the key (starts `gsk_`). It's shown once; keep it in your notes file, never in the repo.
3. Optional but good for children's calls: open **Settings** → **Data Controls** and turn on **Zero Data Retention** if your account offers it, so Groq keeps no copy of requests.
4. To see your free limits: left menu → **Settings** → **Limits**. On 16 December 2026 the free tier was about 10 requests a minute, 100 a day and 8,000 tokens a minute for each of `qwen/qwen3.8-27b`, `openai/gpt-oss-120b` and `openai/gpt-oss-20b`. If a model has gone, pick another one from that page that supports tools, and set `AI_ROUTES` (6d).

#### 6b. OpenRouter (backup, optional)

1. Open **openrouter.ai** and sign in.
2. Top-right menu → **Keys** → **Create Key** → name `kopallo-voice`, and set **Credit limit** to `0` so the key can only use free models → **Create**. Copy the key (starts `sk-or-`).
3. Top-right menu → **Settings** → **Privacy**. Leave training and logging off for both paid and free models. Kopallo also asks every request to skip hosts that keep data; with that on, fewer free models qualify and some requests fall through to the next route.
4. Free models allow about 20 requests a minute and 50 a day while you've bought less than $10 of credit, which is why `OPENROUTER_DAILY_CAP` is 45. Buying credit is your decision and isn't needed for the demo.

#### 6c. Why not Google Gemini?

The Gemini API's terms (checked 13 December 2026) say it may not be used in an app that is directed at, or likely to be used by, people under 18, and that applies to paid use too. Kopallo is for school learners, so Gemini isn't one of the routes.

#### 6d. Settings on the Lambda

Lambda → `kopallo-voice` → **Configuration** → **Environment variables** → **Edit** → **Add environment variable**:

| Key | Value |
|---|---|
| `ANTHROPIC_API_KEY` | The Claude Console key from 6h (paid; goes first when set) |
| `GROQ_API_KEY` | The Groq key from 6a |
| `CEREBRAS_API_KEY` | The Cerebras key from 6f (optional, recommended) |
| `OPENROUTER_API_KEY` | The OpenRouter key from 6b (optional) |

With just these keys Kopallo uses every free route that has a key, in the order in the README. To choose the order yourself, add `AI_ROUTES`, for example `groq:qwen/qwen3.8-27b,groq:openai/gpt-oss-120b,openrouter:openrouter/free`. Photos and booking texts use `AI_VISION_ROUTES` (default `groq:qwen/qwen3.8-27b`, then OpenRouter). **Save**.

Free tiers may keep prompts or use them to improve models (Groq's terms say it doesn't train on them; some free OpenRouter hosts do). That's acceptable for the judges' demo with adult testers. Before real learners call, move to a paid plan with a written data agreement that fits POPIA and COPPA.

#### 6e. Claude on Bedrock (optional last route)

Only if Bedrock works on your account (model access granted and quotas above 0). Add this to the inline policy from step 5, inside `"Statement": [ ... ]`:

```json
    {
      "Sid": "Claude",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": [
        "arn:aws:bedrock:us-east-1:ACCOUNT_ID:inference-profile/us.anthropic.claude-haiku-5-5",
        "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-5-5*"
      ]
    },
```

Then end `AI_ROUTES` with `,bedrock` (and `AI_VISION_ROUTES` too, if you want Claude to read photos when Groq can't). Bedrock is billed per use on your AWS account; `BEDROCK_DAILY_CAP` limits requests a day.

#### 6f. Cerebras (backup, recommended)

Cerebras answers when Groq is at its limit. Its terms (effective 27 August 2024) say it may not use what you send to train or fine-tune models.

1. Open **cloud.cerebras.ai** and sign in (Google, GitHub or email).
2. Left menu → **API Keys** → **Generate API Key** → name it `kopallo-voice` → **Generate**. Click the copy icon. The key starts `csk-`; keep it in your notes file, never in the repo.
3. Lambda → `kopallo-voice` → **Configuration** → **Environment variables** → **Edit** → **Add environment variable** → Key `CEREBRAS_API_KEY`, Value the key → **Save**.

With the key set, Kopallo tries Groq, then Cerebras (`qwen-3.8-27b`, then `gpt-oss-120b`), then OpenRouter. Without it, Cerebras is skipped. The free tier's limits (16 December 2026) were about 300 requests a minute for `qwen-3.8-27b` and 5 a minute for `gpt-oss-120b`. Cerebras offers a trial credit that asks for a card; that's your decision and isn't needed. `CEREBRAS_DAILY_CAP` (0, no cap) limits requests a day.

#### 6g. Other AI settings (optional)

| Key | Default | What it does |
|---|---|---|
| `AI_MAX_TOKENS` | `600` | Most tokens a reply may use. Fewer means each request counts less against the per-minute token limit. |
| `AI_RATE_WAIT_SECONDS` | `12` | When every route is at its limit, how long Kopallo waits for one to free up before saying it'll answer in a few seconds. |
| `CLAUDE_DAILY_CAP` | `1000` | Most Claude Haiku requests a day. 1,000 is at most about $0.35 a day. After it, the free routes answer. `0` means no cap. |
| `LOG_SPEECH` | `false` | `true` adds the first 120 characters of what the learner said and what Kopallo said to each `turn_summary` log line. Use it only for a test call with an adult, then set it back, because it keeps a child's words in the logs. |

#### 6i. Listening settings (optional)

These go into ConversationRelay's TwiML. Attribute names and limits are from Twilio's ConversationRelay page (https://www.twilio.com/docs/voice/twiml/connect/conversationrelay).

| Key | Default | What it does |
|---|---|---|
| `TURN_MIN_SILENCE_MS` | `700` | Sets `turnMinSilence`: how long the learner must be quiet before their turn ends (Twilio allows 100 to 2000, its default is 300). At 300, a learner who paused mid-sentence ("I have a maths test." pause "Calculus.") was cut into two turns, and Kopallo answered half a sentence. Raise it to `900` if that still happens; lower it if replies feel slow. |
| `INTERRUPT_SENSITIVITY` | `medium` | Sets `interruptSensitivity` (`high`, `medium` or `low`; Twilio's default is `high`). Lower means a cough or background voice is less likely to cut Kopallo off mid-sentence. |
| `TTS_VOICE` | `UgBBYS2sOqTuMpoF3BR0-v4` | The English voice: Twilio's own en-US ElevenLabs voice on ElevenLabs' v4 model, which Twilio recommends for "faster turn-taking" (https://www.twilio.com/docs/voice/conversationrelay/voice-configuration). Without a model Twilio uses the older Flash 2 for en-US. ConversationRelay costs $0.07 a minute whichever voice you pick. Set `default` to let Twilio choose, as before round 23, or another ElevenLabs voice ID with `-v4` on the end. If calls fail straight after the greeting with a `relay_error` about the voice, set `default`. |
| `TURN_DETECTION` | `false` | `true` turns on Twilio's semantic end-of-turn detection (`turnDetection`), which listens for whether the sentence sounds finished. Twilio says it isn't PCI compliant or a HIPAA Eligible Service. Try it only if `TURN_MIN_SILENCE_MS` alone doesn't fix split sentences. |

#### 6h. Claude Haiku 5.5 through Anthropic's API (main, paid)

Claude doesn't hit free-tier limits, so it fixes "Kopallo lost track" from busy free routes. A Claude Pro plan doesn't cover the API: it's billed separately, from credit you buy. Signing up, accepting the terms and buying credit are yours to do.

1. Open **platform.claude.com** and sign up or sign in. This is the Claude Console, separate from claude.ai; use the same email if you like.
2. **Buy credit:** **Settings** → **Billing** → **Buy credits** → enter `5` → add your card → confirm. Leave auto-reload off, so nothing is charged again by itself.
3. **Monthly spend limit:** open **Spend limits** (platform.claude.com/spending/spend-limits) → next to **Monthly spend limit**, click **Set limit** (or **Adjust limit**) → enter `5` → save. Claude stops answering for the month at that amount, and the free routes take over.
4. **Key:** **Settings** → **API keys** → **Create key** → name it `kopallo-voice` → **Add** → copy the key (starts `sk-ant-`). It's shown once; keep it in your notes file, never in the repo or a chat.
5. Lambda → `kopallo-voice` → **Configuration** → **Environment variables** → **Edit** → **Add environment variable** → Key `ANTHROPIC_API_KEY`, Value the key → **Save**. Optional: `CLAUDE_DAILY_CAP` (default `1000` requests a day).

With the key set, the routes are Claude Haiku 5.5, then Groq, Cerebras and OpenRouter where their keys are set. Each `ai_answer` log line shows `inputTokens`, `outputTokens` and `estUsd`, the reply's cost in dollars. New accounts start on lower rate limits; the Console's **Rate limits** page shows yours.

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

Kopallo reads hints of how the learner seems from their words (README, "Reading the room"). It's on by default and stores nothing. To turn it off, add `MOOD_CUES` with the value `false`.

Three more optional settings, all on by default with nothing to set:

| Key | Default | What it does |
|---|---|---|
| `EXTRA_LANGUAGES` | `af-ZA,zu-ZA` | Languages a learner can switch to mid-call. `none` keeps every call in English. Add `tn-ZA` only once a test call shows `language_switch_accepted` for Setswana. |
| `LISTEN_MIXED` | `true` | Starts each call listening for English, isiZulu and Afrikaans together, so Kopallo can follow a learner who just starts speaking isiZulu. `false` listens in English until a switch. |
| `PHOTO_TEXT_FROM` | `+1` | Callers whose number starts with one of these (comma-separated) are offered texting a photo. Texts from South African phones to a US number often never arrive. |
| `LANGUAGE_VOICE` | `ygiXC2Oa1BiHksD3WkJZ-v4` | The ElevenLabs voice for those languages. |
| `QUIET_SECONDS` | `20` | Seconds of silence before Kopallo checks in; twice that again and it says goodbye. `0` turns it off. |
| `AI_RATE_WAIT_SECONDS` | `8` | When every free model is at its per-minute limit, how long Kopallo waits for one to free up (saying "One moment" once) before it says sorry. `0` never waits. Up to `20`. |
| `AI_MAX_TOKENS` | `1000` | Most tokens a free model may write in one reply. Lower uses less of Groq's tokens-a-minute limit. |

The quiet check needs the Lambda timeout of 2 minutes from step 2. While a call is quiet, one extra Lambda run waits in the background and looks at the call every 2 seconds; it stops as soon as the learner speaks. New AWS accounts can have a low limit on Lambda runs at once: Lambda → **Dashboard** → **Account-level concurrency**. If it shows 10, ask for more in **Service Quotas** → **AWS Lambda** → **Concurrent executions** (free), or set `QUIET_SECONDS` to `0` for the demo.

### 8. Phone number

1. Twilio Console → **Phone Numbers** → **Manage** → **Buy a number**. Country **United States**, tick **Voice**, **SMS** and **MMS**. Buying costs money each month, so it's your call when.
2. **Phone Numbers** → **Manage** → **Active numbers** → your number.
3. **Voice Configuration** → **A call comes in**: **Webhook**, URL `PUBLIC_BASE_URL/voice`, **HTTP POST**.
4. **Messaging Configuration** → **A message comes in**: **Webhook**, URL `PUBLIC_BASE_URL/sms`, **HTTP POST**.
5. **Save configuration**.

Call the number. You should hear "Hi, it's Kopallo, your maths homework buddy!...". If not, see **Troubleshooting**.

### 8b. A South African number as well (optional)

One Lambda answers both numbers; only the greeting changes. South African numbers can't take MMS photos, so the tutor offers photos only on numbers you list.

1. Twilio Console → **Phone Numbers** → **Regulatory Compliance** → **Bundles** → **Create a Regulatory Bundle**. Country **South Africa**, number type **Local**, end user **Individual**.
2. Upload what Twilio's South Africa page asks for: a government ID with your photo, full name and ID number, and a proof of address (municipal bill, phone statement, retailer account, TV licence or vehicle licence) inside the area of the number's prefix. A PO Box isn't accepted. Submitting the bundle is yours to do; Twilio reviews it before you can buy.
3. Once approved: **Buy a number**, Country **South Africa**, **Local**, tick **Voice**. It costs money each month.
4. Point its **A call comes in** at `PUBLIC_BASE_URL/voice`, **HTTP POST**, the same as the US number. Leave messaging off.
5. Lambda → **Configuration** → **Environment variables** → add `PHOTO_TEXT_NUMBERS` = your US number in `+1...` form. Callers on any other number (the South African one) hear no photo offer, and the tutor knows not to suggest one. Website callers are always offered the page's photo upload.

Use the US number in the Devpost submission: judges can ring it from the US for the price of a local call.

### 8c. A test call from your computer (when your phone can't ring the US number)

Your Twilio number can ring your phone instead. Kopallo greets you like an ordinary call, and these test calls don't count towards the daily per-number limit. Each one costs call minutes from your Twilio balance. On a Mac, in Terminal (type your Auth Token when asked; it isn't shown or saved):

```bash
read -s TWILIO_AUTH_TOKEN
curl -X POST "https://api.twilio.com/2010-04-01/Accounts/YOUR_ACCOUNT_SID/Calls.json" \
  -u "YOUR_ACCOUNT_SID:$TWILIO_AUTH_TOKEN" \
  --data-urlencode "To=+27YOUR_MOBILE" \
  --data-urlencode "From=+1YOUR_TWILIO_NUMBER" \
  --data-urlencode "Url=PUBLIC_BASE_URL/voice" \
  --data-urlencode "MachineDetection=Enable" \
  --data-urlencode "MachineDetectionTimeout=8"
```

The last two lines turn on Twilio's answering-machine detection ([Twilio docs](https://www.twilio.com/docs/voice/answering-machine-detection)). Twilio listens for up to 8 seconds before asking `/voice` what to do, and sends what it heard as `AnsweredBy`. If a voicemail box picked up (`machine_start` or `fax`), Kopallo hangs up straight away and logs `outbound_machine`. If you answer, you'll hear a second or two of silence before the greeting while Twilio decides. Twilio charges for this check on top of the call ([Call resource](https://www.twilio.com/docs/voice/api/call-resource): the call's price "only reflects the charge for connectivity"), so leave those two lines out if you'd rather not pay for it. Without them, Kopallo still hangs up once the voicemail box starts its menu ("If you are satisfied with your message, press 1"), logged as `voicemail_end`.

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

### 10. Callbacks, booking by text, memory, the study log and recap texts (optional)

These four features are off until you set them up. Each step that spends money or sends anything is yours to switch on.

- **Missed-call callback**: a learner rings the South African number, Kopallo refuses the call (so it costs them no airtime) and rings them back 5 minutes later.
- **Booked callback**: on any call the learner can say "call me back tomorrow at 4", and Kopallo rings them then. Between 07:00 and 20:00 their time, up to 14 days ahead.
- **Booking by text**: a learner texts the US number "call me in 10 minutes" or "call me tomorrow at 4pm"; Kopallo texts back to confirm and rings them then. Texting "cancel my call" cancels it.
- **Memory and the study log**: with the learner's yes, Kopallo keeps up to 3 short maths notes and a dated log of what they worked on, for 30 days, reads it back on their next call and starts with a warm-up. Without a log, Kopallo can still say what it texted them before (a study plan, practice questions, a study PDF), and when asked "what did we talk about last time?" it says it keeps no notes of calls and offers a study log. "Forget me" deletes it all at once.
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

US carriers block texts from an unregistered US number to US phones. To send the booking replies and recaps to US phones, register the US number for A2P 10DLC (Twilio Console → **Messaging** → **Regulatory compliance**; the Sole Proprietor option fits one person) or use a verified toll-free number. Both cost money and take days to approve, so they're your call. Without it, a learner who texts "call me in 10 minutes" still gets the call; only the text reply, recap texts and practice-question texts to US phones don't arrive. Texts to South African phones don't need it.

#### 10e. Settings on the Lambda

Lambda → **Configuration** → **Environment variables** → **Edit** → add:

| Key | Value |
|---|---|
| `CALLBACK_LINES` | Both numbers, e.g. `+15551234567,+27101234567` |
| `MISSED_CALL_LINES` | The South African number only |
| `SCHEDULER_ROLE_ARN` | The `kopallo-scheduler` role ARN from 10a |
| `CALLBACK_TARGET_ARN` | The Function ARN from 10a |
| `MEMORY_DAYS` | `30` (or `0` to turn memory off) |
| `RECAP_FROM` | The US number (leave unset to turn recap and practice texts off) |
| `MAX_CHECK_BACKS_PER_CALLER_PER_DAY` | Optional, default `6`: how many "hang up and call back when time's up" calls one learner can get a day (1 to 50) |

The other callback settings, with their defaults, are in `.env.example`.

**Save**. Then make sure the US number's **A message comes in** points at `PUBLIC_BASE_URL/sms` (step 8). The South African number keeps `PUBLIC_BASE_URL/voice`; Kopallo knows from `MISSED_CALL_LINES` to refuse and ring back.

**Try it:** ring the South African number from a South African cellphone and hang up when it sounds busy; Kopallo should ring within about 5 minutes. On a US call, say "can you call me back in 20 minutes?". Text the US number "call me in 2 minutes".

#### 10f. One US number ringing a South African phone (no South African number)

If you only have the US number and test by having Kopallo ring your South African cellphone, the callback and the quiz callback still work, because a callback rings back on the line the call came from. Do 10a, 10b and 10c as written, then in 10e set only:

| Key | Value |
|---|---|
| `CALLBACK_LINES` | The US number only, e.g. `+12723980306` |
| `SCHEDULER_ROLE_ARN` | The `kopallo-scheduler` role ARN from 10a |
| `CALLBACK_TARGET_ARN` | The Function ARN from 10a |
| `MEMORY_DAYS` | `30` (the quiz callback reads the mistakes from the study log and the booking) |

Add `RECAP_FROM` = `+12723980306` too if you want recap texts, study packs, the reminder the evening before a test, daily reminder texts and texted past-paper links. The plan page with the calendar file needs nothing new: it is served by the Function URL you already have, at `/p/...`. Leave `MISSED_CALL_LINES` unset (it's only for a South African number).

**Texts with a South African phone.** Twilio's South Africa page says a text from a US number reaches a South African phone from a random local number instead of the US number, so you can't reply to it; text the US number itself instead. Twilio also says a US number can receive texts from outside +1 only some of the time, and South African networks usually don't send picture messages abroad, so a photo from a South African phone may never arrive. Kopallo answers texts only when callbacks are set up. Each text to South Africa costs money on your Twilio balance. Callbacks ring between 07:00 and 20:00 the learner's time; a call booked for 15 minutes or less from now ("call me in 2 minutes") is always allowed, so a late-night demo still works. To allow later bookings, set `CALLBACK_HOURS`, for example `7-21`.

**Try it:** start the call to your phone the same way as before. Near the end, say "call me in 2 minutes and quiz me on what I got wrong". Kopallo should read the booking back; say goodbye and hang up. It rings your phone about 2 minutes after you booked it (not after you hang up), opening with "Ready for a quick quiz on what tripped you up?". If it doesn't ring, look in CloudWatch for `callback_booked` and `callback_failed`.

### 11. Anonymous bullying reports (optional)

A learner can report bullying on a call. Kopallo takes what happened, where and when, files it after the learner says yes, and reads out an 8-digit reference number. Reports never hold the caller's number, its hash or the call's IDs, and are deleted after 90 days.

Reports stay off until you set a review code, because a learner is told that someone reads them. **Who reads them is your decision.** The default set up here: reports sit in the same DynamoDB table, one person with the review code reads them, and an optional email tells that person a new one has arrived. The email holds only the reference number and whether it's urgent, never what the learner said. Before real learners use this, agree with the school or parents who reads reports and how consent works under POPIA; a short legal check is worth it.

#### 11a. Let Kopallo list reports and send the email

1. Lambda → **Configuration** → **Permissions** → **Role name** → open `kopallo-voice-access` → **Edit** → **JSON**.
2. In the `CallState` statement, add `"dynamodb:Scan"` to the `Action` list, so it reads `["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Scan"]`.
3. Only if you want the email: add this statement at the end of `"Statement": [ ... ]` (put a comma after the one before it), replacing `ACCOUNT_ID`:

```json
    {
      "Sid": "ReportEmail",
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": "arn:aws:ses:us-east-1:ACCOUNT_ID:identity/*"
    }
```

4. **Next** → **Save changes**.

#### 11b. Email addresses (only for the email)

1. Open **Amazon SES** (same region, us-east-1) → **Configuration** → **Identities** → **Create identity**.
2. **Identity type**: **Email address**. Enter the address the email should come **from**. Click **Create identity**, then open the link in the email AWS sends to it.
3. Do the same for the address that should **receive** the notices. A new SES account is in the sandbox, where it can only send to addresses you've verified, so this step is needed until you ask AWS for production access (**Account dashboard** → **Request production access**, which is your call).

#### 11c. Settings on the Lambda

Lambda → **Configuration** → **Environment variables** → **Edit** → add:

| Key | Value |
|---|---|
| `REPORT_REVIEW_CODE` | 40 or more random characters. This turns reports on. Keep it like a password: anyone with it can read every report. |
| `REPORT_RECEIVER` | Who reads them, in plain words Kopallo says to the learner, e.g. `the school's safety officer`. Default: `an adult who looks after these reports`. Up to 80 characters, letters and simple punctuation only. |
| `REPORT_NOTIFY_EMAIL` | (optional) The address that gets a notice for each new report |
| `REPORT_FROM_EMAIL` | (optional, needed with the one above) The verified sender from 11b |
| `REPORT_DAYS` | `90` by default; `0` turns reports off |
| `MAX_REPORTS_PER_DAY` | `100` by default, across all callers |

**Save**.

#### 11d. Reading reports

Send the review code in a header called `x-kopallo-review`. From a terminal (on Windows, type `curl.exe` instead of `curl`):

```bash
curl -H "x-kopallo-review: YOUR_REVIEW_CODE" https://YOUR_FUNCTION_URL/reports
```

You get JSON with the newest urgent, unread reports first. Each has `reference`, `what`, `where`, `when`, `urgent`, `via` (phone or website), `filedOn` and `seenOn`. Once you've read one, mark it read, so a learner who checks their reference number on a later call hears that it was read:

```bash
curl -X POST -H "x-kopallo-review: YOUR_REVIEW_CODE" https://YOUR_FUNCTION_URL/reports/12345678/seen
```

The endpoint allows 60 requests per address per hour and answers 404 while reports are off.

**What's stored in the table** (all under `pk`, each with `expiresAt` so it deletes itself):

| Key | Holds |
|---|---|
| `rec#report#<8 digits>` | One report: what, where, when, urgent, phone or website, the day filed, the day read |
| `rec#memory#<caller hash>` | A learner's study log and notes, only after their yes |
| Daily and hourly counters | Limits on reports per day and reviewer requests per hour |

**Try it:** on a call, say "I had a bad day", then "I want to report bullying". Kopallo should listen first, ask what happened, where and when, read it back, ask before filing, and read out the reference number. Then run the first `curl` above.

---

## Troubleshooting

Logs: Lambda → `kopallo-voice` → **Monitor** → **View CloudWatch logs**. Each line is JSON with an `event` name.

| You see | Likely cause |
|---|---|
| Call says "an application error has occurred" | `/voice` returned 403: wrong `TWILIO_AUTH_TOKEN`, or the webhook URL in Twilio differs from `PUBLIC_BASE_URL/voice` (check for a trailing `/`). |
| `ws_refused` with `bad_signature`, Twilio error 64102 | `WS_URL` differs from the URL in the TwiML, or has a trailing `/`. |
| Greeting plays, then silence, or "sorry" every time | Look for `ai_all_failed` and the `ai_route_failed` lines just before it. |
| `ai_route_failed` with `kind` `auth` (and `ai_auth_failed`) | The key is wrong or was deleted: create a new one (6a, 6b, 6h). That route rests 10 minutes. |
| `ai_route_failed` on `anthropic:claude-haiku-5-5` with `kind` `bad-request` (status 400) or `auth` (status 402) on every turn | The Claude credit or the monthly spend limit has run out (6h). The free routes are answering. |
| `ai_route_failed` with `kind` `refused` | Claude declined that request before saying anything, and the next route answered. A few are normal; many in a row are worth reading with `LOG_SPEECH=true` on a test call. |
| `ai_route_failed` with `kind` `rate` | A free limit was reached; Kopallo moved to the next route. Many in a row means you need another route or a paid plan. |
| `ai_rate_wait` | Every route was at its limit, so Kopallo said "Give me a second" and waited the `ms` shown for one to free up. Adding Cerebras (6f) mostly stops this. |
| `ai_all_failed` | No route could answer. `tried` lists them and `resting` says which were at a limit. The caller heard "I'm a bit slow, give me a few seconds"; look for `busy_retry` just after, which shows whether the answer came. |
| The call connects and the greeting plays, but nothing the caller says gets an answer, and no `turn_` lines appear | The Lambda permission for the `$default` route is missing (step 4, item 8). |
| `language_followed` | The learner spoke another language and Kopallo switched the call to it, shown as `from` and `to`. |
| `language_follow_failed` | Kopallo couldn't read or switch the call's language; it answered in the old one. Check the `relay_error` or `language_switch_failed` line near it. |
| `ai_route_failed` with `kind` `no-model` on OpenRouter | No free model met the privacy and tool requirements just then. Groq answers instead. |
| `ai_route_failed` with `kind` `bad-request` | The model refused the request's shape (often a tool schema). Try another model in `AI_ROUTES`. |
| `ai_route_capped` | That route's daily cap was reached (`CLAUDE_DAILY_CAP`, `GROQ_DAILY_CAP`, `OPENROUTER_DAILY_CAP`). |
| `turn_model_error` with `AiStreamBroken` | The reply broke after Kopallo had started speaking; the caller heard a short sorry and can say it again. |
| `unhandled_error` saying a route `needs GROQ_API_KEY` (or `CEREBRAS_API_KEY`) | `AI_ROUTES` names a provider whose key isn't set (6d, 6f). |
| `unhandled_error` with `Missing required environment variable` | Add that variable in step 7. |
| Photos are ignored | The texting phone isn't US or Canadian, the number isn't in `PHOTO_TEXT_NUMBERS`, or `MAX_PHOTOS_PER_CALL` was reached. |
| Tool errors mentioning `eager_input_streaming` | Set `EAGER_TOOL_STREAMING` to `false`. |
| `missed_call_answered` | No callback could be booked: the caller's number isn't a South African cellphone or US number, a daily callback limit was reached, or `callback_schedule_failed` shows a scheduler permission problem (10a, 10b). |
| `callback_placed`, but no ring | Twilio refused the call: check **Monitor** → **Logs** → **Calls** in Twilio, and the Geo permissions in 10c. |
| `callback_machine` | Voicemail picked up, so Kopallo hung up. |
| A test call keeps talking to your voicemail | If `voicemail_end` and `ai_said_end` never appear, the Lambda is running an older zip: `call_started` shows `built`, when the zip answering calls was built. Add the `MachineDetection` lines in 8c to hang up before Kopallo speaks. |
| You keep having to repeat yourself | Look for `learner_repeated` and `kopallo_reasked` in the logs. Many `learner_repeated` with short `turnsAgo` and no `kopallo_reasked` usually means your sentences are being split: raise `TURN_MIN_SILENCE_MS` (6i). Many `kopallo_reasked` means the AI is re-asking: send the `turn_summary` lines. |
| The study plan isn't made | Look for `study_plan_started`, `plan_slot_filled` and `study_plan_made`. If `flow_offer` with `kind` `pack` never shows, the zip is older than round 22 or texting isn't set up (`RECAP_FROM`). `study_plan_failed` gives the reason. |
| `toolsOffered` changes from turn to turn | That's the list the free routes get. On a Claude turn, `claudeTools` is the same number every turn, and `cachePct` shows up. If `turn_summary` has neither, the zip on the Lambda is older than the cost saver. |
| Text booking gets no reply on a US phone | The US number isn't registered for texting yet (10d). The call should still come. |
| Kopallo says reports aren't available | `REPORT_REVIEW_CODE` isn't set, or `REPORT_DAYS` is `0` (11c). |
| `/reports` answers 403, and `review_refused` in the logs | The header's code differs from `REPORT_REVIEW_CODE`. |
| `/reports` fails with an `AccessDeniedException` about `dynamodb:Scan` | Add `dynamodb:Scan` to the policy (11a). |
| `report_notify_failed` | The SES sender or receiver isn't verified, the account is still in the SES sandbox, or `ses:SendEmail` is missing (11a, 11b). The report is still saved. |
| `language_switch_failed` after a learner asked for another language | Twilio turned the switch down, so the call stayed in English and Kopallo said so. Check the `relay_error` line just before it; set `EXTRA_LANGUAGES` to `none` to stop offering switches, or try another `LANGUAGE_VOICE`. |
| `language_listen_mixed_failed` at the start of calls | Twilio refused `multi` listening. Calls carry on in English; set `LISTEN_MIXED` to `false` to stop trying. |
| `language_request_unavailable` | A learner asked for a language the line can't speak (Setswana while it's off, or isiXhosa). Kopallo said so and offered the others. |
| `goodbye_heard`, then `call_goodbye_end` | The learner said goodbye; Kopallo wrapped up and hung up. `goodbye_cancelled` means they spoke again first, so it stayed on. |
| `timer_set`, `timer_up`, `timer_cancelled`, `timer_failed` | The thinking timer. `timer_failed` means the Lambda couldn't start its background run: check the same `lambda:InvokeFunction` permission as `quiet_job_failed`. |
| `check_back_booked`, then `check_back_hang_up` | The learner agreed to a hang-up-and-call-back timer; Kopallo hung up and booked the call-back. `callback_placed` follows when time is up. |
| `callback_busy` | A check-back call came due while the learner was still on a call, so Kopallo didn't ring. |
| `practice_set_made`, `practice_texted`, `practice_answers` | A practice set was written and checked, texted, and its answers given. |
| `practice_text_failed` or `sms_failed` | Twilio refused the text, so Kopallo read the questions aloud instead. The `code` says why: `21408` means the country is off in Twilio's **Messaging** → **Settings** → **Geo permissions** (10c; the Voice geo permissions are a separate page); `21610` means the learner replied STOP; `21614` means the number can't get texts; `21211` means the number isn't valid. Twilio's **Monitor** → **Logs** → **Errors** shows the same refusal. A refused text never appears in **Messaging** → **Logs**. |
| `sms_sent`, but no text arrives | Twilio took the text (`status` `queued` or `accepted`, with its `sid`). Search Twilio's **Monitor** → **Logs** → **Messaging** for that `sid` to see whether the phone network delivered it. South African networks show texts from a US number as coming from a different local number. |
| Kopallo says it's texting, but there's no `sms_sent` or `sms_failed` line | No text was asked of Twilio. Look for `flow_offer_heard` (how the learner's answer to "text or read?" was read) and `practice_text_skipped`. |
| `call_quiet_end`, and calls end after a quiet spell | Nobody spoke after a check-in. Raise `QUIET_SECONDS`, or set it to `0` to turn this off. |
| `quiet_job_failed` | The Lambda couldn't start its own background run: check the `lambda:InvokeFunction` permission from step 5. The call still works, without the quiet check. |
| Calls cut out with Lambda `TooManyRequestsException` (throttling) | The account's Lambda concurrency limit is low (see step 7). Ask for more, or set `QUIET_SECONDS` to `0`. |
| Kopallo asks "is everything okay?" too often | The learner's words matched a hint (README, "Reading the room"). Set `MOOD_CUES` to `false` to stop the hints. |

### Reading one call in CloudWatch

Search the log group for these words (CloudWatch → **Log groups** → `/aws/lambda/kopallo-voice` → **Search log group**, then type a word in the filter box):

| Word | One line per | What it tells you |
|---|---|---|
| `turn_summary` | turn | `outcome`, `route` (which model answered), `toolsOffered` (the tools the free routes get, picked per turn, so it changes from turn to turn), `claudeTools` (how many tools Claude gets: every one, every turn, so it stays the same), `toolsCalled`, `historyStored`, `historySent`, `language`, and on Claude `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` and `cachePct` (the share of the prompt read from the cache) for the whole turn; with `LOG_SPEECH=true`, also `heard` and `said` |
| `ai_answer` | AI reply | `route`, `ms`, `promptChars`, `estPromptTokens`, `maxTokens`, `after` (routes that failed first); on Claude also the real `inputTokens`, `outputTokens`, cache tokens and `estUsd` (that reply's cost in dollars) |
| `ai_route_failed` | failed try | `route`, `kind` (`rate`, `auth`, `timeout`...), `status`, `retryAfterSec`, `limit` |
| `ai_all_failed` | turn no AI could answer | `tried`, `resting` |
| `busy_retry` | retry after "give me a few seconds" | `round` and `outcome` (`answered`, `still-busy`, `spoke`) |
| `flow_done` | learner line | which code path answered without the AI (`goodbye`, `checkback`, `watch`, `note`, or `none`) |
| `goodbye_heard`, `call_goodbye_end` | goodbye | Kopallo heard a goodbye and hung up |
| `flow_time_ask`, `flow_offer`, `flow_offer_answer`, `flow_check_back`, `flow_timer` | "give me time" | the offer, the yes or no, and the booked call-back or quiet timer |
| `check_back_booked` | call-back | the check-back call was booked |
| `flow_practice_ask`, `flow_offer_heard`, `practice_texted` | practice questions | the questions made, how the learner's answer to "text or read?" was read (`yes`, `no` or `unclear`), and whether they were texted |
| `sms_sent`, `sms_failed` | text to Twilio | every text Kopallo asks Twilio to send: `sid` and `status` when Twilio took it, or the `code` when it refused (only the country code of the number, like `+27`) |
| `step_check` | learner line with maths | `checked` and `wrong`: how many spoken steps Kopallo's checker compared with the problem, and how many were wrong (also in `turn_summary` as `stepsChecked` and `stepsWrong`) |
| `flow_offer` with `kind: "pack"` | "I have a test next Tuesday" | Kopallo offered the study pack by code; `days` is how many days until the test (0 when no day was said) |
| `study_pack_saved` | study pack | `days`, `topics`, `practice` (checked questions kept, calculus ones made by code included) and `dropped` |
| `practice_set_made` | practice questions from the AI | `made` names the calculus kind when code made them |
| `pack_made` | study PDF | `topic`, `questions`, `dropped`, `version` (2 and up for a refine), `level`, `notes`, `example`, `papers` |
| `pdf_link_texted`, `pdf_link_failed` | study PDF link | the link went by text, or Twilio's error `code` |
| `pdf_opened` | someone opened a study PDF link | `questions`, `version` and `bytes` (no address or token) |
| `outbound_machine` | a test call answered by a voicemail box | Twilio's answering-machine check (`MachineDetection=Enable`, step 8c) heard a machine (`answeredBy`), so Kopallo hung up before the call started |
| `voicemail_end` | a voicemail box or phone menu on the call | the line sounded like a recording ("leave your message after the tone", "press 1 to...", "the person you are calling is not available"), so Kopallo hung up at once without replying (`words` is the length of the line, never its words) |
| `ai_said_end`, then `call_goodbye_end` | AI reply | the AI said it was ending the call ("I'm ending the call now. Goodbye."), so Kopallo hung up once that was said |
| `call_started` | call | `outbound` (a call you placed), `answeredBy` (Twilio's answering-machine result, when you asked for it), `built` (when the Lambda zip was built, in UTC: check it matches the zip you uploaded) |
| `call_limit_skipped` | a call you placed from your Twilio account | the daily per-number limit (`MAX_CALLS_PER_CALLER_PER_DAY`, default 10) only counts calls that ring in, so test calls don't lock you out |
| `study_plan_started` | the learner said yes to the study plan | `haveDay` and `topics`: what they had already told Kopallo, so it isn't asked again |
| `plan_slot_filled` | an answer during the study plan | `slot` is `day`, `topics`, `time`, `offer` (a topic or day said right after the offer) or `skipped` ("I don't know") |
| `plan_slot_reask` | an answer that didn't answer the plan's question | `tries`, and `movedOn` true when Kopallo went on with what it had rather than asking a third time |
| `study_plan_made` | the plan was saved for texting | `days` to the test, `topics`, `practice` (checked questions), `daily` (reminder texts booked), `link` (plan link made), `time` (`said`, `moved` into texting hours, `default` 5 pm, or `none`) |
| `study_plan_failed`, `study_plan_dropped` | the plan couldn't be saved, or the learner said never mind | `reason` or `why` |
| `learner_repeated` | learner line | they said much the same as one of their last 4 lines (`turnsAgo`): they had to repeat themselves. No words are logged. Also in `turn_summary` as `learnerRepeated` |
| `kopallo_reasked` | AI reply | Kopallo asked much the same question it already asked on this call. Also in `turn_summary` as `reasked` |
| `call_facts` | learner line with a name, grade, topic or test day | counts only: `facts`, and `name`, `grade`, `testDay` true or false, `topics` a number. What they said is kept for this call only and given to the AI each turn, so it never asks again |
| `turn_timing` | each AI reply | milliseconds from the learner's words reaching Kopallo: `aiAskedMs` (AI asked), `firstWordsMs` (first words sent to Twilio), plus `aiFirstTextMs` (the AI's own wait), `firstPhraseChars` and `totalMs`. Add about 0.7 s of pause (`TURN_MIN_SILENCE_MS`) before and about 0.1 to 0.3 s of voice after for what the learner feels |
| `turn_timing` with `outcome` `superseded` | the reply stopped early | `stoppedBy`: `caller_cut_in` (the learner talked over Kopallo) or `more_words` (more of their sentence arrived after a pause); `spokenChars` is how much had gone out. The next reply answers both parts |
| `waited_for_rest` | a line that stopped mid-sentence ("I'm in...", "so the answer is,") | Kopallo waited 0.6 s for the rest; `more: true` means the rest came and both parts were answered together |
| `goodbye_heard` (`joined`, `words`), `goodbye_said`, `goodbye_wait` (`waitMs`) | goodbye | the goodbye was heard (`joined: true` when a pause split it, like "I gotta" + "go."), Kopallo said its own goodbye, and it is waiting `waitMs` for that to be heard |
| `goodbye_interrupt_ignored` | a cut-in over Kopallo's goodbye | the learner (or the line's echo) cut in; Kopallo keeps going and waits 2.5 s for any words |
| `goodbye_followup` / `goodbye_cancelled` (`by: learner_spoke`) | a line during Kopallo's goodbye | "bye" or "thanks, you too" took the hang-up over; a question ("wait, one more") cancelled it |
| `goodbye_stopped` (`why`) | goodbye | this wait stopped: `newer_line` (the newer line decides), `newer_line_first` or `call_gone` |
| `goodbye_not_said` (`why`) | goodbye | the goodbye was heard but Kopallo couldn't say its line (`stopped`: a newer line came first) |
| `goodbye_near_miss` (`words`, `text` only with `LOG_SPEECH=true`) | a short line with "bye", "go", "leave" or "later" | it didn't count as a goodbye, so the AI answered: send this line so the check can learn it |
| `hangup_sent` (`method: relay_end`, `ok`) | ending the call | the ConversationRelay end message went out; Twilio then asks /connect-action, which answers Hangup |
| `hangup_confirmed` (`ms`) | ending the call | the call's socket closed, so Twilio ended it |
| `hangup_sent` (`method: rest`, `status`) / `hangup_failed` | ending the call | the socket was still open 4 s after the end message, so Kopallo ended the call through Twilio's API; `status: completed` means it worked |
| `ai_said_bye` | AI reply | the learner said a leaving word the goodbye check missed, and the AI said bye, so Kopallo hung up |
| `ai_bye_missed` (`asked`) | AI reply | the learner said a leaving word and the AI didn't say goodbye (`asked: true` means it asked a question), so the call stayed open: send this line |
| `memory_loaded` (`studyLog`, `mistakes`, `sentBefore`) | call start (phone calls) | how many study-log lines and mistake notes Kopallo found for this learner (`studyLog: null` means none, because they never said yes to a log), and how many things it texted them before (a plan, practice, a study PDF) that it can mention |
| `prompt_lang` | learner line | the language Twilio's listener reported for that line |

## Adding the physics checker

`src/shared/verify/` holds the maths checker only. To check physics working too, copy `src/lib/verify/check.ts` and `physics.ts` from the main Kopallo repo into `src/shared/verify/`, and in `src/tutor/prompt.ts` change `runCheck` to call `checkWorking` from `check.ts` instead of `checkSteps`.

## What it costs (rough)

- Twilio numbers: US local $1.15 a month; South African local $1.50 a month.
- Twilio per call minute: ConversationRelay $0.07, plus $0.0085 on the US number, $0.0107 on the South African number, or $0.004 from the website button.
- Callbacks are calls Kopallo pays for: about $0.05 a minute from the South African number to a South African cellphone, about $0.014 a minute from the US number to a US phone, plus ConversationRelay's $0.07. Answering-machine detection adds $0.0075 per callback.
- Texts: a recap to a South African cellphone is about $0.14 per part (a recap is one or two parts). Texts to US phones are under a cent each plus carrier fees, after registration (10d).
- AWS: Lambda, API Gateway, DynamoDB and EventBridge Scheduler are cents for a hackathon's worth of calls. The quiet check adds a short Lambda run while a call is silent; it stops as soon as the learner speaks, and fits easily in Lambda's free tier for a demo. SES report emails are $0.10 per 1,000.
- AI: Claude Haiku 5.5 came to about $0.0004 to $0.0008 a turn on the first live test (17 December 2026), about 1 cent for a 3-minute call and 2 to 3 cents for a 10-minute call (README, "What Claude Haiku 5.5 costs"), so $5 is roughly 500 short calls; the spend limit in 6h caps it. Groq's and OpenRouter's free tiers cost nothing (an OpenRouter key with a credit limit of 0 can't spend). The optional Bedrock route is billed per use.

Set a billing alarm in both consoles before sharing the number.
