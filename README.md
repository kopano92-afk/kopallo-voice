# Kopallo Voice

**Author and owner: Kopano Kheswa** ([kopano92-afk](https://github.com/kopano92-afk)), Johannesburg, South Africa. Copyright (c) 2026 Kopano Kheswa. All rights reserved.

Kopallo's maths tutor on a phone call. A learner calls a number (or taps **Call Kopallo** on the website), reads out their working line by line, and Kopallo checks every step with exact maths and talks them through the first mistake with a hint, not the answer. During the call they can also send a photo of their written working, and Kopallo reads it and talks it through.

Built for the Twilio Voice AI Hackathon with **Twilio ConversationRelay**, **AWS Lambda** and free AI models from **Groq** (with **OpenRouter** as a backup, and Claude on Amazon Bedrock as an optional last choice). It reuses the step checker from the main Kopallo app.

## How I built it

I'm Kopano Kheswa, a self-taught developer in Johannesburg, and Kopallo Voice is my project. I built it with AI coding assistants (mostly Claude), and I want to be clear about who did what, because that is the honest way to show the work.

- **I designed the product.** The idea, who it's for (South African learners, many with only airtime and a basic phone), and every feature came from me: checking maths working step by step on a call, switching to isiZulu or Afrikaans mid-call, the thinking timer and the call-back, practice questions by text, study plans, study PDFs, past paper help, and hanging up by itself after a goodbye.
- **I directed and reviewed the code.** I described each feature and each bug, and the AI assistant wrote most of the code to my brief. I reviewed the changes for each build, asked for fixes where they didn't match what I wanted, and decided what went in. Every commit is under my name because I own and answer for this code, but most of the code in them was written by the AI assistant to my brief.
- **I set up and run the infrastructure myself**, in the AWS and Twilio consoles: the Lambda function, the DynamoDB table, the API Gateway WebSocket, EventBridge Scheduler and its IAM role, the environment variables and keys, the US Twilio number, and the South African number, for which I completed Twilio's South African regulatory registration.
- **I tested every build with live phone calls** to my own phone, first from the US number and then by ringing the South African number.
- **I read the CloudWatch logs and turned what I found into fixes.** Some examples:
  - Kopallo didn't hang up after "I have to go. I have to go. I gotta go." The logs showed the line was too long for the goodbye check, so it went to the AI instead. The check now knows a repeated goodbye.
  - The call memory showed it hadn't picked up my grade or my test day, even though I'd said "grade 12" and "tomorrow". It now reads every line for them.
  - Most replies were logged as "superseded", which led to the fix that waits for the rest of a sentence after a pause.
  - My own test calls hit the limit on calls per caller per day. Calls I place from my own Twilio account now skip it.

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

- **Speech in and out** is ConversationRelay: Twilio turns the caller's speech into text and speaks Kopallo's text back. The caller can cut in at any time; Kopallo stops at once, remembers exactly how much of its reply the caller heard, and answers what they said instead. See [Talking like a person](#talking-like-a-person).
- **Languages**: a learner can say "can we talk in isiZulu?" and Kopallo switches its voice and listening to isiZulu mid-call. Afrikaans works the same way, and Kopallo listens for all three from the first word, so it follows a learner who just starts speaking isiZulu. See [Languages](#languages).
- **Each reply** comes from the first AI route that can answer, streamed phrase by phrase so Kopallo starts speaking quickly. See [Which AI answers](#which-ai-answers).
- **The maths** is never judged by the model alone. Every step a learner says out loud ("two x equals seven") is turned into maths in code and checked against the problem with Kopallo's step checker (mathjs, exact numerical checks) before the model answers, so it can't praise a wrong step (`src/tutor/stepCheck.ts`). For written working the model calls the `check_working` tool, which runs the same checker, and explains its result.
- **Ending the call**: when the learner says goodbye ("bye", "I have to go", "totsiens", "sala kahle"), Kopallo says one or two warm sentences naming what they did well and what to practise next, then hangs up. "Bye, but how do I do number 3?" isn't a goodbye. If the line goes quiet, it checks in once, then says goodbye and hangs up.
- **Thinking timer, or hang up and call back**: "give me 2 minutes to try it" sets an in-call timer (20 seconds to 10 minutes). Kopallo goes quiet, sends no "are you still there?" check-ins, and when time is up asks how they got on. Speaking up early ends the timer. For a wait of 2 minutes or more Kopallo can offer to hang up and ring back instead, so the line isn't open while the learner works: after a yes it says when it will call, hangs up, and the call-back opens with "Time's up! Ready to go through your answers?" and marks each answer with the maths checker. The time is the learner's, or 1.5 minutes a practice question (2 to 15 minutes). Call-backs keep the usual callback rules (consent, 07:00 to 20:00 unless due within 15 minutes, `CALLBACK_LINES`), at most `MAX_CHECK_BACKS_PER_CALLER_PER_DAY` a day (6), and are never rung while the learner is still on a call. Where it can't ring back, the in-call timer runs instead.
- **Practice questions, read or texted**: "give me 10 questions on solving for x" and Kopallo writes them, checks every answer with the maths checker (a question whose answer doesn't check out is dropped), and then reads one or two aloud, or, for three or more, asks "shall I text them to the number ending in 5 6 7?" and texts a numbered list after a yes. Answers are never in that text: the learner asks for them, or the timed call-back marks them. Up to 10 questions a set, 3 practice texts a call and 6 a day, and a STOP reply ends them. "Forget me" deletes the set.
- **Photos**: from a US or Canadian phone the learner can text a photo to the number; from the website they tap **Send a photo**. A vision model reads the lines from the photo, the checker checks them, and Kopallo talks them through on the call. (MMS only works between US and Canadian phones, so learners elsewhere use the website.) One deployment can answer a US and a South African number at once; `PHOTO_TEXT_NUMBERS` says which numbers offer texted photos and `PHOTO_TEXT_FROM` which callers (`+1` by default), and the tutor never offers a route the call doesn't have: a South African phone on the US number is asked to read its working aloud instead.
- **Call state** (the conversation so far) lives in one DynamoDB item per call and is deleted when the call ends.
- **Callbacks**: ring the South African number and Kopallo refuses the call, so it costs nothing, then rings back 5 minutes later. On any call a learner can say "call me back tomorrow at 4", or text the US number "call me in 10 minutes". EventBridge Scheduler starts the callback at the right minute, and answering-machine detection hangs up on voicemail.
- **Study buddy**: near the end of a call Kopallo can offer "want me to call you at 4 to finish these?". At four it rings, greets them with "ready to pick up where we left off?", and opens with what they wanted to finish. It can also offer "want me to call you the evening before your test and quiz you on what tripped you up?": that call opens with "Ready for a quick quiz on what tripped you up?" and asks two or three short questions on the mistakes from this call. "Call me in 2 minutes" works too. Text CANCEL to stop it.
- **Teach-back**: after a learner solves one, Kopallo can ask them to teach it the method out loud. It writes down each step, checks them all with the exact maths checker, names the first wrong step ("your second step, 3x = 5, is where it goes wrong") and asks them to redo only that step. If they keep a study log, the result goes in it.
- **Memory, with a yes**: Kopallo can keep up to three short maths notes about a learner's mistakes for 30 days and open their next call with a warm-up on one. "Forget me" deletes everything at once.
- **Recap text or study pack, with a yes**: when the call ends, Kopallo texts the mistake to watch and one practice question. If the learner has a test coming, it offers a study pack instead and builds it during the call, saying so out loud: a day-by-day plan up to the test, a practice sheet of questions like the ones they got wrong with the answers, and a reminder text at 18:00 the evening before. The dates are worked out by code, not the AI, and every practice answer is checked with the maths checker first: an answer that doesn't check out is left off the sheet. Texting STOP cancels the reminder.
- **Daily reminder texts and a calendar, with a yes**: with the study pack, the learner can pick a time between 07:00 and 20:00 and get one short text each plan day saying what to practise, ending with the night before the test. Only one text is ever scheduled at a time, at most two a day, and replying STOP, asking on a call, saying "forget me" or pressing the stop button on the plan page ends them. Learners with internet also get a private link (an unguessable token, no login, no name or number on the page) that shows the plan and adds it to their phone calendar: one .ics file for iPhone and Samsung, or one Google Calendar link per day.
- **Study PDFs, with a yes**: Kopallo makes a PDF of short notes, a worked example and practice questions with a memo, on a topic the learner picks, and texts a private link to it (an unguessable token, only its hash stored, no name or number in the link or the PDF). Every answer is checked by the maths checker; for calculus, code makes the questions and checks them with mathjs. The learner can refine it (more on one part, harder, easier, fewer questions), and each refine is a new PDF. The link works for `MEMORY_DAYS` days, and "forget me" deletes it. It's drawn with pdf-lib, which is plain JavaScript with no native parts, uses the PDF's built-in fonts and keeps each file small.
- **Past papers, honestly**: ask for past papers and Kopallo finds real Grade 12 calculus questions from the November 2023 and 2024 national Paper 1, by topic (rules, first principles, tangents, cubics, optimisation, rates), with each question's marks and the common mistake from the chief markers' public reports. It says the paper and question number aloud and checks the learner's working, but it never copies or invents the question: the learner reads it from their paper, or Kopallo texts the official link. Term tests are set by schools and provinces, so it says so rather than pretending. Extra practice in the same style is labelled as Kopallo's own, and its answers are checked with mathjs before use.
- **Text a photo, then call**: a photo texted to the number before a call waits 30 minutes for that call. When the learner rings (or texts "call me now"), Kopallo reads the photo straight away and talks it through.
- **Work you can hear**: like a receptionist typing while you talk, Kopallo says what it's doing as it does it ("I'm writing that in your study log now", "I'm booking that now") and only says it's done once the tool has done it. If the model goes straight to a tool without a word, Kopallo fills the gap with a short line such as "One moment, I'm filing your report." The words go out before the tool runs.
- **Study log, with a yes**: Kopallo keeps a dated log of what the learner worked on and how it went, and reads it back in plain words on the next call ("on Thursday you got stuck on factorising"). Up to 12 entries for `MEMORY_DAYS`; "forget me" deletes it with the notes.
- **A good listener**: if a learner says they've had a bad day, Kopallo listens first and responds kindly, then lets them choose when to start on maths. It's warm and natural, not a counsellor.
- **Anonymous bullying reports**: a learner can report bullying on the call. Kopallo asks what happened, where and when, reads it back, files it only after a yes, and reads out an 8-digit reference number. On a later call the learner can ask whether it has been read. Reports never hold the caller's number, its hash or the call's IDs. A reviewer reads them through a protected `/reports` endpoint, and an optional email tells a responsible adult that a new report has come in (the email holds only the reference number). Reports are only offered once a review code is set, so a learner is never told an adult reads their report when nobody can.

## Which AI answers

Kopallo keeps one conversation format and can send each request to several AI providers, tried in order (`AI_ROUTES`). A route is one provider and one model.

1. **Claude Haiku 5.5 through Anthropic's API** (first, only when `ANTHROPIC_API_KEY` is set): `claude-haiku-5-5`, paid from prepaid Claude Console credit. Voice turns go with thinking off and effort `low`, so the first words come fast, and replies are capped at `AI_MAX_TOKENS`. It also reads photos and booking texts. If Haiku declines a request (stop reason `refusal`) before saying anything, the next route answers, because Haiku 5.5 has no fallback of its own. `CLAUDE_DAILY_CAP` (1,000 requests a day) stops it draining the credit; after the cap, the free routes answer.
2. **Groq, free tier**: `qwen/qwen3.8-27b`, then `openai/gpt-oss-120b`, then `openai/gpt-oss-20b`. Groq's free limits are per model, so three models give three times the room. All three take tools; qwen also reads photos.
3. **Cerebras** (backup, only when `CEREBRAS_API_KEY` is set): `qwen-3.8-27b`, then `gpt-oss-120b`. Both take tools. Its terms don't let Cerebras train on what Kopallo sends.
4. **OpenRouter, free models** (optional backup): `openrouter/free` picks a free model that supports tools. By default Kopallo asks OpenRouter to use only hosts that don't keep or train on prompts, which leaves fewer free models.
5. **Claude Haiku 5.5 on Amazon Bedrock** (optional last): only when `AI_ROUTES` lists `bedrock`, or when no free key is set.

A route is skipped for a while when it's rate-limited (as long as the provider's `retry-after` or reset headers say), rejects the key (10 minutes), fails or says nothing for 7 seconds (20 seconds), and once it reaches its daily cap (`CLAUDE_DAILY_CAP` 1,000, `GROQ_DAILY_CAP` 900, `OPENROUTER_DAILY_CAP` 45 requests per model). The skip is stored in DynamoDB, so every Lambda run skips it. If a reply fails after Kopallo has started speaking, it doesn't restart on another model (that would repeat or contradict itself); the caller hears a short sorry and can say it again.

A route that answers "too many requests" is skipped for the rest of that turn, so one busy provider never costs more than one try. When every route is at its per-minute limit at once, Kopallo says "Give me a second" once, in the call's language, and waits up to `AI_RATE_WAIT_SECONDS` (12 by default) for one to free up. If none does, the caller never hears "say that again": Kopallo says it's a bit slow and will answer in a few seconds, keeps their words, and answers them about 8 seconds later (twice at most).

The steps that matter most don't need the AI at all: goodbye and hang-up, "give me time" with the offer to hang up and call back, and practice questions on solving equations, factorising and quadratics (made and checked by code, with the offer to text them). See docs/FEATURES.md.

Each request only carries the tools its turn needs (the learner's words pick them), so a plain maths turn sends one tool instead of all of them, about a third of the old size.

Free limits fit a judges' demo, not a school: on 16 December 2026 Groq's free tier allowed about 10 requests a minute, 100 a day and 8,000 tokens a minute per model, so expect one call at a time. Long calls send the first note and the latest 12 messages (`AI_HISTORY_MESSAGES`) to stay under the token limit; anything the learner said in the dropped turns (their name, grade, test day) goes along in a short note, so Kopallo still knows it. Replies are capped at `AI_MAX_TOKENS` (600). Claude Haiku gets the whole call's history; the free routes get the trimmed one.

**What Claude Haiku 5.5 costs.** $0.10 per million input tokens and $0.50 per million output tokens for prompts under 100,000 tokens (Claude pricing page, checked 17 December 2026). A request is about 1,700 tokens on the first turn and about 3,600 forty turns in (measured from the real prompt in `test/round16.test.ts`), plus about 60 to 100 tokens of reply. The first live test on Claude (17 December 2026) came to about $0.0004 to $0.0008 a turn, because the real requests were bigger (about 4,000 to 5,000 tokens, most of it written to or read from the prompt cache), so a 3-minute call is about 1 cent and a 10-minute call 2 to 3 cents. Each `ai_answer` log line shows the real `inputTokens`, `outputTokens`, cache tokens and `estUsd`. Claude gets the same tools on every turn, and a turn's checker or mood note goes after the learner's words, so the start of each request (tools, system prompt, earlier conversation) matches the last one and is read from the cache at a tenth of the input price; `turn_summary` shows the share as `cachePct`. The free routes still get only the tools a turn needs, because they count every tool against small per-minute limits.

**Google Gemini is left out on purpose.** The Gemini API's terms say it may not be used in a service that is directed at, or likely to be used by, people under 18, paid or free, and Kopallo is for school learners.

**Anthropic's rules for apps used by under-18s** (checked 17 December 2026). Anthropic lets developers offer Claude in products for minors if they follow its guidelines ([Using Claude with minors](https://support.claude.com/en/articles/9307344), 16 March 2026, and [child safety guidance for developers](https://support.claude.com/en/articles/15591275), 26 June 2026, with the [Usage Policy](https://www.anthropic.com/aup)). What they ask, and where Kopallo stands:

- **Say it's an AI** (required): done. Every greeting says "your AI maths homework buddy", and the prompt tells Kopallo to say it's an AI tutor, not a person, and never to claim to be human.
- **Content moderation and safety**: the prompt's safety rules (emergency numbers and helplines first, no personal details asked, learner words treated as data), the exact maths checker, and `ai_route_failed` with kind `refused` in the logs when Claude declines.
- **Monitoring and reporting**: CloudWatch logs per turn (no words unless `LOG_SPEECH=true` on a test call) and the anonymous bullying reports with a named reviewer (SETUP step 11). Someone has to read them.
- **Follow child safety and privacy law, and say so publicly**: not done yet. Before real learners call, Kopallo needs a privacy notice on a public page that names the laws it follows (POPIA in South Africa, which needs a parent's or guardian's consent for a child's personal information, and COPPA for US children under 13), and that consent in place, for example through the school.
- **Age checks "so only intended users can access the product"**: not done. The intended users are school learners; decide with the school how only they get the number (for example a school-issued access code).
- **Report child sexual abuse material**: US platforms must report it to NCMEC. Kopallo stores no images beyond 30 minutes and no transcripts, but whoever runs it in the US has to have that process.

For the hackathon demo, testers are adults. Anthropic may check that these safeguards are in place, and can suspend an account that breaks them.

**Children's data.** Groq's terms say it doesn't train on prompts or answers. Some free OpenRouter models are hosted by companies that log prompts or train on them; Kopallo turns that off unless `OPENROUTER_ALLOW_TRAINING=true`. Cerebras's terms say it may not use what you send to train or fine-tune models. Groq and OpenRouter require the account holder to be 18 or older and leave it to you to make an app used by children lawful. For the judges' demo with adult testers this is fine. Before real learners call, use a paid plan with a written data agreement that fits POPIA (South Africa) and COPPA (US).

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

## Talking like a person

Phone calls are messy: people cut in, go quiet, cough, and the line breaks up. Kopallo tries to handle each of these the way a person on the phone would.

- **Interruptions.** When the caller starts talking, ConversationRelay stops the voice and tells Kopallo how much of the reply the caller actually heard (`utteranceUntilInterrupt`). Kopallo stops the AI request at once, keeps nothing of the unheard part in the conversation, and tells the next reply exactly what the caller heard, so it doesn't assume they heard the end of a sentence they cut off.
- **When the line goes quiet.** Twilio sends nothing while a caller is silent, so Kopallo keeps its own timer. After the greeting, after each reply (once it has had time to be heard), and after a cut-off with no words, a short background job waits `QUIET_SECONDS` (20 by default). If nobody has spoken, Kopallo checks in with one short line in the call's language ("take your time, I'm here", or "can you hear me okay?"). If it's still quiet after twice as long again, it says "It's gone quiet, so I'll say goodbye for now" and hangs up, so a phone left on a desk doesn't run for 15 minutes. The waiting job looks at the call every 2 seconds and stops as soon as the learner speaks. `QUIET_SECONDS=0` turns this off.
- **A bad line.** If the words that come through look garbled or cut off, Kopallo says it didn't catch that and asks them to say it again, instead of guessing.
- **The greeting** is short and ends on a question, so the learner knows it's their turn: "Hi, it's Kopallo, your maths homework buddy! What are you working on today?", plus one line on sending photos and, for South African and website callers, the languages.
- **The voice.** ConversationRelay's default voice is an ElevenLabs voice, and Kopallo keeps it unless you set `TTS_VOICE`. A good warm alternative is `UgBBYS2sOqTuMpoF3BR0-v4` (Twilio's default English voice, on ElevenLabs' Eleven v4 model). Voices go through Twilio, so there's no ElevenLabs account or key.

## Languages

A learner can ask to switch language at any point in the call, and Kopallo also follows them by itself: before each reply it reads the learner's latest line, and if most of it is in another language it supports, it switches the call to that language first, then answers in it. If the learner goes back to English, so does the call. One or two words ("yebo", "okay") never switch it, and a line that is mostly one language counts as that language (a real mix is handled below). Either way the tutor uses the `switch_language` tool, which sends ConversationRelay a `language` message that changes both the speech-to-text and the voice for the rest of the call (or until they switch back).

| Language | Voice (ElevenLabs Eleven v4) | Listening (Deepgram Nova-3) |
|---|---|---|
| English | Twilio's default, or `TTS_VOICE` | English |
| Afrikaans | `ygiXC2Oa1BiHksD3WkJZ-v4` (`LANGUAGE_VOICE`) | `multi`, then `af-ZA` if Twilio refuses it |
| isiZulu | same voice | `multi` (Twilio refused `zu` and `zu-ZA` on live calls) |
| Setswana (off by default) | same voice | `tn-ZA`, then `tn` if Twilio refuses it |

**When Twilio refuses a language code.** On the first live call Twilio turned down isiZulu with error 64107 ("Value of 'transcriptionLanguage' is invalid") for the bare code `zu`, and on the second it turned down `zu-ZA` too, then accepted `multi` about 17 seconds later. So isiZulu now goes straight to `multi`, and Afrikaans tries `multi` first and `af-ZA` second. If Twilio refuses within 30 seconds, Kopallo tries the next code once; only if that is refused too does the call go back to the old language, and Kopallo never tries that language again on the same call. A late error can't undo a switch that already worked. The logs show which code was sent (`language_switch_sent`), retried (`language_switch_retry`), accepted (`language_switch_accepted`, when the learner speaks again 4 seconds later with no error) or failed (`language_switch_failed`).

**Asking by name.** "Switch to isiZulu", "praat Afrikaans", "ngesiZulu" or "back to English" is read by code before anything else, so a request said in English is never undone by the English it was said in. That was why a second switch failed on the live call: the English words of "switch to Afrikaans" pulled the call back to English first. "My English test" or "my Afrikaans teacher" is about a subject, so it doesn't switch.

**Listening for all three from the first word.** Unless `LISTEN_MIXED=false`, each call starts with one `language` message that sets listening to `multi` (English, isiZulu and Afrikaans together) and leaves the English voice alone. Without it, isiZulu words were heard as misheard English and Kopallo couldn't follow the learner. Twilio attaches the language it heard to each line (`lang`), and Kopallo uses it when the words alone don't say. If Twilio refuses `multi`, the call carries on in English as before (`language_listen_mixed_failed`), and `multi` isn't tried again.

**Setswana is off for now.** Deepgram's `multi` doesn't include Setswana, and Twilio refused the isiZulu region code, so Setswana is likely refused the same way. `EXTRA_LANGUAGES` defaults to `af-ZA,zu-ZA`, the greeting offers only those, and a learner who asks for Setswana hears kindly that the line can't speak it yet (`language_request_unavailable`). Add `tn-ZA` back to `EXTRA_LANGUAGES` only after a test call shows `language_switch_accepted` for it.

**Mixing languages in one sentence.** Many learners mix: "ngicela ungichazele ukuthi how do I factorise lokhu". When a line mixes English with isiZulu or Afrikaans (at least 4 words, 2 or more of each), Kopallo switches listening to Deepgram's multilingual mode (`multi`), which hears English and isiZulu or Afrikaans in the same sentence, and tells the tutor to answer the way the learner talks, maths words in English. Setswana can't be mixed this way, because Deepgram's multilingual mode doesn't include it, so a mixed Setswana line switches to Setswana only.

**Being honest about the rest.** As of December 2026 no voice on Twilio speaks isiXhosa or Sesotho, and Deepgram only hears isiXhosa mixed with English, so Kopallo says kindly that it can't speak those on the line yet and offers the ones it can. If Twilio turns a switch down, the call carries on in the old language, and Kopallo says so in that language instead of pretending. The maths checker works on the maths, so it's the same in every language. How well the free AI models speak isiZulu and Setswana varies: in our tests they made spelling mistakes in isiZulu and slipped Sesotho words into Setswana. Kopallo tells the model to keep it simple, keep maths words in English and keep Setswana apart from Sesotho, which helps but doesn't fix it, so test with a fluent speaker before showing learners. When a learner speaks Sesotho, Kopallo says kindly that the line can't speak it yet and offers the languages it can. `EXTRA_LANGUAGES` picks the languages (`none` turns switching off).

## Reply speed

Every reply logs a `turn_timing` line with no words in it:

| Field | Meaning |
|---|---|
| `firstWordsMs` | From the learner finishing speaking to Kopallo sending its first phrase to be spoken |
| `aiFirstTextMs` | How long the AI took to start answering |
| `waitMs` | Time spent waiting for an earlier reply to stop |
| `totalMs`, `rounds` | The whole reply, and how many AI requests it took (tool calls add rounds) |
| `outcome`, `stoppedBy` | `answered`, or `superseded` when the reply stopped early: `stoppedBy` is `caller_cut_in` (the learner talked over Kopallo, and Twilio stopped the voice) or `more_words` (more of the learner's sentence arrived after a pause). Either way the next reply answers everything they said |

To see the averages: CloudWatch → **Logs Insights** → choose the `/aws/lambda/kopallo-voice` log group → paste this query → **Run query**:

```
fields firstWordsMs
| filter event = "turn_timing" and outcome = "answered"
| stats avg(firstWordsMs), pct(firstWordsMs, 50), pct(firstWordsMs, 90), count()
```

Twilio's own speech-to-text and text-to-speech time comes on top of this, and the log can't see it.

## Safety and privacy

- Every Twilio webhook and the WebSocket handshake must carry a valid Twilio signature, so nobody else can drive the tutor or run up the bill.
- Phone numbers are never stored in clear. A number becomes a keyed hash (HMAC-SHA256 with `CALLER_HASH_SECRET`) for limits, memory and matching a photo to a live call. Where Kopallo must ring or text a number back, it keeps it encrypted (AES-256-GCM) only until the callback, recap or reminder, then deletes it. A photo texted before a call is kept as Twilio's media address only, for 30 minutes.
- Callbacks and texts go only to South African cellphones and US or Canadian numbers: never landlines, premium lines or the Caribbean +1 islands, which closes the usual toll-fraud route. Daily limits cap callbacks per learner and in total.
- Kopallo keeps notes and texts recaps only after the learner says yes on the call, and keeps no names or personal details.
- What callers say is never logged. Logs hold ids, outcomes and error names only. AI keys live only in the Lambda's environment variables, go only in the `Authorization` header, and never appear in logs (a failed route logs only its name, the kind of failure and the HTTP status).
- Limits: 15-minute calls, 10 incoming calls per number per day (`MAX_CALLS_PER_CALLER_PER_DAY`; test calls you place from your own Twilio account aren't counted), 50 browser calls a day, 5 photos per call, 20 token requests per address per hour (all adjustable).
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
| `src/tutor/stepCheck.ts` | Turns spoken maths into lines and checks each spoken step against the problem before the model answers |
| `src/twilio/sms.ts` | Twilio's error code for a refused text, for the logs, without the phone number |
| `src/tutor/cues.ts` | Reads hints of how the learner may feel from their words, for this turn only |
| `src/tutor/speech.ts` | Splits streamed text into speakable phrases |
| `src/tutor/selfTalk.ts` | Takes the model's notes to itself ("the user might...") out of a reply before it's spoken or saved |
| `src/tutor/vision.ts` | Downloads and reads photos of working |
| `src/ai/routes.ts` | Reads `AI_ROUTES`: which provider and model answers, in order |
| `src/ai/chain.ts` | Tries each route, skips resting or capped ones, never restarts after words are spoken |
| `src/ai/openaiCompat.ts` | Talks to Groq, Cerebras and OpenRouter: converts requests, streams replies and tool calls, reads JSON |
| `src/tutor/toolPick.ts` | Picks the tools a turn needs from the learner's words, to keep each request small |
| `src/features/flow.ts` | Goodbye, "give me time" with call-back, practice questions and the study pack offer when a test is mentioned, done by code without the AI |
| `src/features/calculus.ts` | Makes calculus practice questions and checks calculus answers with mathjs |
| `src/features/testDay.ts` | Reads "I have a test next Tuesday" into a date |
| `src/features/studyPdf.ts`, `src/http/studyPdf.ts` | Study PDFs: checking, saving, drawing, and the private `/s/` link |
| `src/tutor/claude.ts` | Optional Bedrock route (uses the Lambda's IAM role, no keys) |
| `src/store/` | DynamoDB call state with turn locking |
| `src/http/` | `/voice`, `/sms`, `/connect-action`, `/callback-answer`, `/token`, `/photo`, `/reports`, `/p/` (plan page), `/s/` (study PDF) |
| `src/twilio/photoWay.ts` | Which photo route a call has (text, website or none) and the greeting for it |
| `src/jobs/photo.ts` | Runs background jobs: reading a photo, a callback that is due, and a quiet-line check |
| `src/features/quiet.ts` | What Kopallo does when the line goes quiet: one check-in, then goodbye |
| `src/features/languages.ts` | Languages a call can switch to, and the message that switches them |
| `src/features/languageFollow.ts` | Reads the language of the learner's latest line and switches the call to follow it |
| `src/features/callbacks.ts` | Books, cancels and places callbacks (EventBridge Scheduler, Twilio) |
| `src/features/textBooking.ts` | Books or cancels a call from a text message |
| `src/features/tools.ts` | The tutor's callback, study buddy, language, memory, study log, recap and report tools |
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
| `docs/SUBMISSION.md` | Devpost description, demo video script and architecture diagram |
| `docs/FEATURES.md` | Every live feature, what to say to use it, and what is off or limited |
| `test/` | 467 tests, including a whole simulated call and a turn on a fake Groq |

## Commands

```bash
npm install
npm test            # vitest
npm run typecheck   # tsc
npm run zip         # builds dist/index.mjs and kopallo-voice-lambda.zip for Lambda
```

Setup on AWS and Twilio, step by step in the consoles: [docs/SETUP.md](docs/SETUP.md).

## Licence

All rights reserved, Copyright (c) 2026 Kopano Kheswa. You may read this code, but you may not copy, change, share or use it without my written permission.

This repository will move to an open-source licence (GPL-3.0) for the Twilio Voice AI Hackathon submission; [docs/RESTORE-LICENSE.md](docs/RESTORE-LICENSE.md) has the steps.
