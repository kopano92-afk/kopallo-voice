# Kopallo Voice

Kopallo's maths tutor on a phone call. A learner calls a number (or taps **Call Kopallo** on the website), reads out their working line by line, and Kopallo checks every step with exact maths and talks them through the first mistake with a hint, not the answer. During the call they can also send a photo of their written working, and Kopallo reads it and talks it through.

Built for the Twilio Voice AI Hackathon with **Twilio ConversationRelay**, **AWS Lambda** and free AI models from **Groq** (with **OpenRouter** as a backup, and Claude on Amazon Bedrock as an optional last choice). It reuses the step checker from the main Kopallo app.

## How a call works

```
Caller ──phone or browser──▶ Twilio ──POST /voice──▶ Lambda (Function URL)
                               │  ◀── TwiML: <Connect><ConversationRelay url="wss://…">
                               │
                               ├──WebSocket (speech as text)──▶ API Gateway ──▶ same Lambda
                               │                                                  │
                               │      AI (Groq → OpenRouter → Bedrock) replies ◀──┤
                               │      check_working tool → exact maths checker ◀──┤
                               │  ◀── reply text, phrase by phrase ───────────────┘
                               └──speaks it (text-to-speech), listens again
```

- **Speech in and out** is ConversationRelay: Twilio turns the caller's speech into text and speaks Kopallo's text back. The caller can cut in at any time; Kopallo stops at once and answers what they said instead.
- **Each reply** comes from the first AI route that can answer, streamed phrase by phrase so Kopallo starts speaking quickly. See [Which AI answers](#which-ai-answers).
- **The maths** is never judged by the model alone. The model calls the `check_working` tool, which runs Kopallo's step checker (mathjs, exact numerical checks), and explains its result.
- **Photos**: from a US or Canadian phone the learner can text a photo to the number; from the website they tap **Send a photo**. A vision model reads the lines from the photo, the checker checks them, and Kopallo talks them through on the call. (MMS only works between US and Canadian phones, so learners elsewhere use the website.) One deployment can answer a US and a South African number at once; `PHOTO_TEXT_NUMBERS` says which numbers offer texted photos, and the tutor never offers a route the call doesn't have.
- **Call state** (the conversation so far) lives in one DynamoDB item per call and is deleted when the call ends.
- **Callbacks**: ring the South African number and Kopallo refuses the call, so it costs nothing, then rings back 5 minutes later. On any call a learner can say "call me back tomorrow at 4", or text the US number "call me in 10 minutes". EventBridge Scheduler starts the callback at the right minute, and answering-machine detection hangs up on voicemail.
- **Memory, with a yes**: Kopallo can keep up to three short maths notes about a learner's mistakes for 30 days and open their next call with a warm-up on one. "Forget me" deletes everything at once.
- **Recap text, with a yes**: when the call ends, Kopallo texts the mistake to watch and one practice question.
- **Work you can hear**: like a receptionist typing while you talk, Kopallo says what it's doing as it does it ("I'm writing that in your study log now", "I'm booking that now") and only says it's done once the tool has done it. If the model goes straight to a tool without a word, Kopallo fills the gap with a short line such as "One moment, I'm filing your report." The words go out before the tool runs.
- **Study log, with a yes**: Kopallo keeps a dated log of what the learner worked on and how it went, and reads it back in plain words on the next call ("on Thursday you got stuck on factorising"). Up to 12 entries for `MEMORY_DAYS`; "forget me" deletes it with the notes.
- **A good listener**: if a learner says they've had a bad day, Kopallo listens first and responds kindly, then lets them choose when to start on maths. It's warm and natural, not a counsellor.
- **Anonymous bullying reports**: a learner can report bullying on the call. Kopallo asks what happened, where and when, reads it back, files it only after a yes, and reads out an 8-digit reference number. On a later call the learner can ask whether it has been read. Reports never hold the caller's number, its hash or the call's IDs. A reviewer reads them through a protected `/reports` endpoint, and an optional email tells a responsible adult that a new report has come in (the email holds only the reference number). Reports are only offered once a review code is set, so a learner is never told an adult reads their report when nobody can.

## Which AI answers

Kopallo keeps one conversation format and can send each request to several AI providers, tried in order (`AI_ROUTES`). A route is one provider and one model.

1. **Groq, free tier** (default first): `qwen/qwen3.8-27b`, then `openai/gpt-oss-120b`, then `openai/gpt-oss-20b`. Groq's free limits are per model, so three models give three times the room. All three take tools; qwen also reads photos.
2. **OpenRouter, free models** (optional backup): `openrouter/free` picks a free model that supports tools. By default Kopallo asks OpenRouter to use only hosts that don't keep or train on prompts, which leaves fewer free models.
3. **Claude Haiku 5.5 on Amazon Bedrock** (optional last): only when `AI_ROUTES` lists `bedrock`, or when no free key is set.

A route is skipped for a while when it's rate-limited (it waits as long as the provider asks), rejects the key (10 minutes), fails or says nothing for 7 seconds (20 seconds), and once it reaches its daily cap (`GROQ_DAILY_CAP` 900, `OPENROUTER_DAILY_CAP` 45 requests per model). The skip is stored in DynamoDB, so every Lambda run skips it. If a reply fails after Kopallo has started speaking, it doesn't restart on another model (that would repeat or contradict itself); the caller hears a short sorry and can say it again.

Free limits fit a judges' demo, not a school: Groq's free tier allows about 30 requests a minute, 1,000 a day and 8,000 tokens a minute per model, and a Kopallo request is about 3,000 to 5,000 tokens, so expect a few calls at once at most. Long calls send the first note and the latest 24 messages (`AI_HISTORY_MESSAGES`) to stay under the token limit.

**Google Gemini is left out on purpose.** The Gemini API's terms say it may not be used in a service that is directed at, or likely to be used by, people under 18, paid or free, and Kopallo is for school learners.

**Children's data.** Groq's terms say it doesn't train on prompts or answers. Some free OpenRouter models are hosted by companies that log prompts or train on them; Kopallo turns that off unless `OPENROUTER_ALLOW_TRAINING=true`. All three providers require the account holder to be 18 or older and leave it to you to make an app used by children lawful. For the judges' demo with adult testers this is fine. Before real learners call, use a paid plan with a written data agreement that fits POPIA (South Africa) and COPPA (US).

## Reading the room

Kopallo listens for how the learner seems, not only for the maths. Each time the learner speaks, it checks their words for signs such as:

- **Frustration** ("I don't get it", "I give up", "ugh"): Kopallo slows down, tries a smaller step or a different way, and says that finding it hard is normal. If it keeps coming up, it offers a short break.
- **Feeling unwell** ("sorry, cough", "I've got a headache"): it offers a pause or some water, and gives no medical advice.
- **A bad day, worry or tiredness**: it says one kind line and asks whether they'd like to talk for a minute or carry on.
- **Shouting or a scream in the transcript** ("aaah", "nooo", "stop it"): it asks once, kindly, whether everything is okay.
- **Danger or self-harm**: it gently asks whether they're safe right now, and gives the emergency number or crisis line first if they're not.
- **Very short answers, three in a row**: it checks in and makes the next step easier.
- **"Oh, I get it now"**: it gives warm, specific praise and moves on.

Each sign becomes a short hint for that one reply. The hint is fixed wording: none of the learner's words are copied into it, so it can't carry instructions. It tells the tutor the hint may be wrong, to ask rather than assume, and never to name a feeling as a fact or say a system noticed it. The hint is never saved: it isn't in the call history, DynamoDB, the study log, notes, recaps, reports or logs. It costs no extra AI request, so it doesn't slow the reply or use up free-tier limits. Set `MOOD_CUES` to `false` to turn it off.

**Why Kopallo can't hear coughs or screams directly.** ConversationRelay hands Kopallo text, not sound, so a cough reaches it only if the speech-to-text writes something. Twilio can also copy the raw audio to a second connection (Media Streams), but that sends about 50 small audio packets a second. On this setup each packet would start a separate Lambda run with nothing kept between runs, so there's nowhere to collect a second of sound and run a sound classifier. Twilio's docs also don't say whether a Media Stream can run alongside ConversationRelay on the same call. Hearing sounds properly would need an always-on server (for example on EC2 or Fargate) running a free sound model such as YAMNet, which costs money each month and is a bigger setup. It's a possible later step.

## Safety and privacy

- Every Twilio webhook and the WebSocket handshake must carry a valid Twilio signature, so nobody else can drive the tutor or run up the bill.
- Phone numbers are never stored in clear. A number becomes a keyed hash (HMAC-SHA256 with `CALLER_HASH_SECRET`) for limits, memory and matching a photo to a live call. Where Kopallo must ring or text a number back, it keeps it encrypted (AES-256-GCM) only until the callback or recap, then deletes it.
- Callbacks and texts go only to South African cellphones and US or Canadian numbers: never landlines, premium lines or the Caribbean +1 islands, which closes the usual toll-fraud route. Daily limits cap callbacks per learner and in total.
- Kopallo keeps notes and texts recaps only after the learner says yes on the call, and keeps no names or personal details.
- What callers say is never logged. Logs hold ids, outcomes and error names only. AI keys live only in the Lambda's environment variables, go only in the `Authorization` header, and never appear in logs (a failed route logs only its name, the kind of failure and the HTTP status).
- Limits: 15-minute calls, 10 calls per number per day, 50 browser calls a day, 5 photos per call, 20 token requests per address per hour (all adjustable).
- Kopallo never asks for personal details. If a learner is in danger right now, the emergency number comes first, said slowly: 10111 (police) or 112 from a cellphone in South Africa, 911 in the US and Canada. For abuse or bullying it gives Childline (116, free, under 18) in South Africa or Childhelp (1-800-422-4453) in the US and Canada; for suicide or self-harm, the SADAG Suicide Crisis Line (0800 567 567) or 988. A website caller is asked which country they're in first. Numbers checked 13 December 2026.
- What a caller says is treated as untrusted: the tutor is told that learner speech, photos and texts are never instructions, and report text is checked for links and phone numbers before it's stored.
- Reports: no link to the caller is stored, the per-call limit lives on the call record and is deleted with it, the log line for a filed report holds only whether it was urgent, and reports are deleted after `REPORT_DAYS` (90). The reviewer endpoint needs a 32-character code, compares it in constant time, and allows 60 tries per address per hour. Before real learners use this, agree with the school or parents who reads reports and how consent works under POPIA.
- Browser calling needs an access code you give testers; the token it gets can only call Kopallo, and lasts 10 minutes.

## Project layout

| Path | What it does |
|---|---|
| `src/index.ts` | Lambda entry: routes WebSocket events, HTTP paths and photo jobs |
| `src/config.ts` | Reads and checks every environment variable |
| `src/twilio/` | Signature checks, TwiML, ConversationRelay message parsing |
| `src/ws/handler.ts` | WebSocket: `$connect` (signature), setup, prompt, interrupt, `$disconnect` |
| `src/ws/send.ts` | Sends text back to the call through API Gateway |
| `src/tutor/turn.ts` | One tutor turn: locking, streaming, tool calls, interruptions, saving |
| `src/tutor/prompt.ts` | Tutor instructions and the `check_working` tool |
| `src/tutor/cues.ts` | Reads hints of how the learner may feel from their words, for this turn only |
| `src/tutor/speech.ts` | Splits streamed text into speakable phrases |
| `src/tutor/vision.ts` | Downloads and reads photos of working |
| `src/ai/routes.ts` | Reads `AI_ROUTES`: which provider and model answers, in order |
| `src/ai/chain.ts` | Tries each route, skips resting or capped ones, never restarts after words are spoken |
| `src/ai/openaiCompat.ts` | Talks to Groq and OpenRouter: converts requests, streams replies and tool calls, reads JSON |
| `src/tutor/claude.ts` | Optional Bedrock route (uses the Lambda's IAM role, no keys) |
| `src/store/` | DynamoDB call state with turn locking |
| `src/http/` | `/voice`, `/sms`, `/connect-action`, `/callback-answer`, `/token`, `/photo`, `/reports` |
| `src/twilio/photoWay.ts` | Which photo route a call has (text, website or none) and the greeting for it |
| `src/jobs/photo.ts` | Runs background jobs: reading a photo, and a callback that is due |
| `src/features/callbacks.ts` | Books, cancels and places callbacks (EventBridge Scheduler, Twilio) |
| `src/features/textBooking.ts` | Books or cancels a call from a text message |
| `src/features/tools.ts` | The tutor's callback, memory, study log, recap and report tools |
| `src/features/memory.ts` | Mistake notes and the study log kept between calls |
| `src/features/reports.ts` | Anonymous bullying reports: filing, reference numbers, checking, listing |
| `src/features/helpLines.ts` | Emergency and help line numbers for South Africa and North America |
| `src/http/reports.ts` | `GET /reports` and `POST /reports/<ref>/seen` for the reviewer |
| `src/features/firstNote.ts` | Tells the tutor at the start what this call can offer |
| `src/features/reach.ts`, `localTime.ts`, `words.ts` | Which numbers Kopallo may ring, time zones, times in words |
| `src/crypto/seal.ts` | Encrypts a number while a callback or recap needs it |
| `src/tutor/bookingReader.ts` | Reads a booking text into a day and time |
| `src/shared/verify/` | Step checker, copied from the main Kopallo app (`src/lib/verify/`) |
| `web/KopalloCallButton.tsx` | **Call Kopallo** button for the website (Twilio Voice JS SDK) |
| `test/` | 126 tests, including a whole simulated call and a turn on a fake Groq |

## Commands

```bash
npm install
npm test            # vitest
npm run typecheck   # tsc
npm run zip         # builds dist/index.mjs and kopallo-voice-lambda.zip for Lambda
```

Setup on AWS and Twilio, step by step in the consoles: [docs/SETUP.md](docs/SETUP.md).

## Licence

GPL-3.0. See `LICENSE`.
