# Kopallo Voice

Kopallo's maths tutor on a phone call. A learner calls a number (or taps **Call Kopallo** on the website), reads out their working line by line, and Kopallo checks every step with exact maths and talks them through the first mistake with a hint, not the answer. During the call they can also send a photo of their written working, and Kopallo reads it and talks it through.

Built for the Twilio Voice AI Hackathon with **Twilio ConversationRelay**, **AWS Lambda** and **Claude on Amazon Bedrock**. It reuses the step checker from the main Kopallo app.

## How a call works

```
Caller ──phone or browser──▶ Twilio ──POST /voice──▶ Lambda (Function URL)
                               │  ◀── TwiML: <Connect><ConversationRelay url="wss://…">
                               │
                               ├──WebSocket (speech as text)──▶ API Gateway ──▶ same Lambda
                               │                                                  │
                               │      Claude (Bedrock) streams a reply ◀──────────┤
                               │      check_working tool → exact maths checker ◀──┤
                               │  ◀── reply text, phrase by phrase ───────────────┘
                               └──speaks it (text-to-speech), listens again
```

- **Speech in and out** is ConversationRelay: Twilio turns the caller's speech into text and speaks Kopallo's text back. The caller can cut in at any time; Kopallo stops at once and answers what they said instead.
- **Each reply** comes from Claude Haiku 5.5 on Bedrock, streamed phrase by phrase so Kopallo starts speaking quickly.
- **The maths** is never judged by the model alone. Claude calls the `check_working` tool, which runs Kopallo's step checker (mathjs, exact numerical checks), and explains its result.
- **Photos**: from a US or Canadian phone the learner can text a photo to the number; from the website they tap **Send a photo**. Claude reads the lines from the photo, the checker checks them, and Kopallo talks them through on the call. (MMS only works between US and Canadian phones, so learners elsewhere use the website.) One deployment can answer a US and a South African number at once; `PHOTO_TEXT_NUMBERS` says which numbers offer texted photos, and the tutor never offers a route the call doesn't have.
- **Call state** (the conversation so far) lives in one DynamoDB item per call and is deleted when the call ends.
- **Callbacks**: ring the South African number and Kopallo refuses the call, so it costs nothing, then rings back 5 minutes later. On any call a learner can say "call me back tomorrow at 4", or text the US number "call me in 10 minutes". EventBridge Scheduler starts the callback at the right minute, and answering-machine detection hangs up on voicemail.
- **Memory, with a yes**: Kopallo can keep up to three short maths notes about a learner's mistakes for 30 days and open their next call with a warm-up on one. "Forget me" deletes everything at once.
- **Recap text, with a yes**: when the call ends, Kopallo texts the mistake to watch and one practice question.

## Safety and privacy

- Every Twilio webhook and the WebSocket handshake must carry a valid Twilio signature, so nobody else can drive the tutor or run up the bill.
- Phone numbers are never stored in clear. A number becomes a keyed hash (HMAC-SHA256 with `CALLER_HASH_SECRET`) for limits, memory and matching a photo to a live call. Where Kopallo must ring or text a number back, it keeps it encrypted (AES-256-GCM) only until the callback or recap, then deletes it.
- Callbacks and texts go only to South African cellphones and US or Canadian numbers: never landlines, premium lines or the Caribbean +1 islands, which closes the usual toll-fraud route. Daily limits cap callbacks per learner and in total.
- Kopallo keeps notes and texts recaps only after the learner says yes on the call, and keeps no names or personal details.
- What callers say is never logged. Logs hold ids, outcomes and error names only.
- Limits: 15-minute calls, 10 calls per number per day, 50 browser calls a day, 5 photos per call, 20 token requests per address per hour (all adjustable).
- Kopallo stays on schoolwork, never asks for personal details, and points a learner who says they're unsafe to a trusted adult and Childline (116 in South Africa).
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
| `src/tutor/speech.ts` | Splits streamed text into speakable phrases |
| `src/tutor/vision.ts` | Downloads and reads photos of working |
| `src/tutor/claude.ts` | Bedrock client (uses the Lambda's IAM role, no keys) |
| `src/store/` | DynamoDB call state with turn locking |
| `src/http/` | `/voice`, `/sms`, `/connect-action`, `/callback-answer`, `/token`, `/photo` |
| `src/twilio/photoWay.ts` | Which photo route a call has (text, website or none) and the greeting for it |
| `src/jobs/photo.ts` | Runs background jobs: reading a photo, and a callback that is due |
| `src/features/callbacks.ts` | Books, cancels and places callbacks (EventBridge Scheduler, Twilio) |
| `src/features/textBooking.ts` | Books or cancels a call from a text message |
| `src/features/tools.ts` | The tutor's callback, memory and recap tools |
| `src/features/memory.ts` | Mistake notes kept between calls |
| `src/features/firstNote.ts` | Tells the tutor at the start what this call can offer |
| `src/features/reach.ts`, `localTime.ts`, `words.ts` | Which numbers Kopallo may ring, time zones, times in words |
| `src/crypto/seal.ts` | Encrypts a number while a callback or recap needs it |
| `src/tutor/bookingReader.ts` | Claude reads a booking text into a day and time |
| `src/shared/verify/` | Step checker, copied from the main Kopallo app (`src/lib/verify/`) |
| `web/KopalloCallButton.tsx` | **Call Kopallo** button for the website (Twilio Voice JS SDK) |
| `test/` | 75 tests, including a whole simulated call |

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
