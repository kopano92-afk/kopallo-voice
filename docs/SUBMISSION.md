# Kopallo Voice: Devpost submission kit

Everything to paste into Devpost and to record the demo video. Fill in the parts in [square brackets] before you submit. Submitting is yours to do on Devpost.

Checklist from the rules (twilio.devpost.com):

- Track: **Track 1, an agent that does real work**.
- A phone number judges can dial: [your US Kopallo number, in +1 format]. Optional second line for South Africa: [your South African number].
- A public repository with an open-source licence: [https://github.com/kopano92-afk/kopallo-voice], licence GPL-3.0 (in `LICENSE`). The licence is off for now (all rights reserved); put it back first with the steps in [RESTORE-LICENSE.md](RESTORE-LICENSE.md). Make the repository public before you submit.
- A public YouTube demo video under 3 minutes: script below.
- Optional architecture diagram: `docs/architecture.svg`, and the Mermaid version below. If Devpost wants a picture file, open the SVG in Chrome and take a screenshot.
- Deadline: 25 January 2027, 5:00 PM Pacific (26 January, 3:00 AM in Johannesburg).

---

## Devpost description

### Tagline

Call a number, read out your maths homework, and a patient tutor checks every step, in English, Afrikaans or isiZulu.

### Inspiration

In South Africa most learners have a phone, but few have a tutor, data for apps, or an adult at home who can check their maths at 9 at night. A phone call works on any phone. I wanted a homework buddy you can just call: one that checks your working properly instead of guessing, notices when you're stuck or having a bad day, speaks your language, and calls you back when you want to finish later.

### What it does

You call Kopallo and read your working out loud, line by line ("two x plus three equals seven, two x equals four, x equals two"). Kopallo:

- **Checks every step with exact maths**, not the AI's opinion. The AI calls a step checker (mathjs) and explains its result, then gives a hint to the first wrong step, not the answer.
- **Lets you cut in at any time.** It stops talking instantly, keeps track of exactly what you heard, and answers what you said.
- **Follows your language.** Start talking in isiZulu or Afrikaans and it answers in that language, because it listens for all three from your first word. Or just say "switch to isiZulu", then "now Afrikaans", then "back to English". For languages it can't speak on the line yet (like Setswana and isiXhosa), it says so honestly and never offers them.
- **Gives you thinking time, then calls you back.** "Give me 5 minutes to try these" and it offers to hang up so you're not paying for a silent line, then rings when time's up and marks each answer with the maths checker. For a short wait it just goes quiet on the call.
- **Sets you practice.** "Give me 10 questions on solving for x" and it writes them, checks every answer with the maths checker first, then texts you a numbered list (one or two it just reads out). Answers come when you ask, or on the call-back.
- **Says goodbye like a tutor.** Say bye and it names one thing you did well and what to practise next, then hangs up. Leave the phone on the desk and it checks in once, then hangs up.
- **Reads photos of your working.** From a US phone, text a photo to the number; anywhere, add it on the website. It talks you through it on the same call. On other phones it asks you to read your working aloud instead.
- **Does work you can hear**, like a receptionist: "I'm writing that in your study log now", "Done, I'll call you at four".
- **Is your study buddy.** "Want me to call you at 4 to finish these?" At four it rings you, and opens with what you wanted to finish. Or "want me to call you the evening before your test?": that call quizzes you on exactly what you got wrong. Text CANCEL to stop it.
- **Follows you when you mix languages.** Say "ngicela ungichazele how do I factorise lokhu" and it keeps listening in English and isiZulu at once, and answers the way you talk.
- **Does the work, not just the talking.** With a test coming, it builds you a study pack on the call ("I'm putting your study pack together now"): a day-by-day plan up to the test, practice questions like the ones you got wrong with checked answers, and a reminder text the evening before.
- **Texts you every day, if you want.** Pick a time and it texts each day what to practise, until your test. Reply STOP any time. With internet, one private link puts the plan in your phone's calendar.
- **Works through real past papers.** "I need past papers for calculus" gets real questions from the national November Grade 12 papers, by number, with what markers said most learners got wrong, and your working checked step by step. It never invents a past-paper question, and says so when there's no paper for your grade or term.
- **Lets you teach it back.** Explain your method step by step and it checks every step, names the exact step that went wrong, and asks you to redo just that step.
- **Remembers, with your yes.** A study log of what you worked on, so the next call starts with a quick warm-up. "Forget me" deletes everything.
- **Reads the room.** If you say you've had a bad day, sound frustrated, go quiet or the line breaks up, it responds like a kind person would: it listens, checks in, asks you to repeat, or says goodbye if the phone was left on the desk.
- **Keeps learners safe.** A learner can make an anonymous bullying report on the call and gets a reference number. If someone is in danger, Kopallo gives the emergency number or child helpline first.

### How we built it

- **Twilio ConversationRelay** handles speech: Deepgram speech-to-text, ElevenLabs voices, interruption detection. Kopallo's server speaks ConversationRelay's WebSocket protocol, including `interrupt` (with `utteranceUntilInterrupt`) and the `language` message for switching languages mid-call.
- **AWS Lambda** runs everything: one function behind a Function URL (Twilio webhooks) and an API Gateway WebSocket (the live call). **DynamoDB** holds the call state with turn locking, so a newer sentence or an interruption cancels the reply in progress and nothing the caller said is lost. **EventBridge Scheduler** places callbacks at the booked minute, with answering-machine detection.
- **Free AI models**: Groq first (three models, each with its own free limit), OpenRouter free models as backup (only hosts that don't train on prompts), and Claude on Amazon Bedrock as an optional last choice. If one is rate-limited or slow, the next one answers.
- **Tools the AI calls**: `check_working` (exact maths), `teach_back` (checks a method explained aloud), `book_callback` (with a study-buddy topic or a quiz), `switch_language` (with a mixed-language mode), the study log, recap texts, and anonymous reports.
- **Silence handling**: Twilio sends nothing while a caller is quiet, so Kopallo runs its own timer as a short background job that checks the call every 2 seconds and stops as soon as the learner speaks.
- **Speed**: every reply logs how long the caller waited for the first words, with none of the words, so we can watch latency in CloudWatch without storing what children say.
- 210 automated tests, including whole simulated calls.

### Challenges we ran into

- **Interruptions that keep the story straight.** When a caller cuts in, the AI's reply has to stop mid-stream, and the next reply must know exactly what the caller heard, not what the AI planned to say.
- **Silence has no event.** ConversationRelay tells you when someone speaks, not when they don't. We built a timer that never keeps a Lambda waiting once the learner talks again.
- **Languages, honestly.** We checked which South African languages Twilio's voices and speech-to-text really support. Twilio refused the isiZulu region code on a live call and accepted Deepgram's multilingual mode, so Kopallo uses that for isiZulu and Afrikaans. Setswana isn't in that mode, so it stays off until a live call shows it works; isiXhosa and Sesotho don't have a voice yet. Kopallo says so instead of pretending.
- **Free AI for children.** Gemini's terms don't allow services used by under-18s, so we left it out, and we turned off OpenRouter hosts that train on prompts.
- **Hearing coughs and screams.** ConversationRelay gives us text, not sound. Real sound detection needs an always-on server, so for now Kopallo reads mood from the learner's words and never stores it.

### Accomplishments that we're proud of

- The maths is never made up: every "that step is right" comes from an exact checker.
- A tutor that switches into isiZulu mid-sentence, on a normal phone call.
- A study buddy that calls you back at four and remembers where you left off.
- A safety path built in from the start: anonymous reports with a reference number, and the right helpline for the caller's country.

### What we learned

Good voice agents are mostly about the moments between words: being cut off, silence, a bad line, the language the caller is most comfortable in. Getting those right matters more than a longer answer.

### What's next for Kopallo Voice

- isiXhosa and Sesotho as soon as a voice supports them.
- Hearing sounds (coughs, distress) with a small always-on audio server.
- Physics and science working, using the same step checker.
- Pilots with schools, with paid AI plans and data agreements that fit POPIA and COPPA.

### Built with

twilio, conversationrelay, twilio-voice, elevenlabs, deepgram, aws-lambda, amazon-api-gateway, amazon-dynamodb, amazon-eventbridge-scheduler, groq, openrouter, amazon-bedrock, typescript, node.js, mathjs

### Try it out

- Call: [your US Kopallo number]
- Code: [repository link]

---

## Demo video script (2 minutes 50 seconds)

Record the screen with your phone mirrored, or film the phone next to the laptop, with the call on speaker. Show captions of both sides of the call: judges watch with the sound off as often as with it on. Use your own voice as the learner, and only made-up homework and made-up situations.

| Time | Shot | What is said |
|---|---|---|
| 0:00 to 0:12 | Title card: "Kopallo Voice: a maths tutor you can call". Then the phone dialling. | Voice-over: "Lots of learners have a phone but no tutor. So I built one you can just call." |
| 0:12 to 0:25 | Phone on speaker, captions on screen. | Kopallo: "Hi, it's Kopallo, your maths homework buddy! ... What are you working on today?" You: "Can you check my working? Two x plus three equals seven. Two x equals ten. x equals five." |
| 0:25 to 0:45 | Same shot. Add a small label: "exact maths checker, not AI guessing". | Kopallo: "Let me check that working... Your first line is right. Have another look at line two: what do you get when you take three from both sides?" You: "Oh, four. So x is two." Kopallo praises it. |
| 0:45 to 1:00 | Label: "Interrupt any time". | Ask a question, and while Kopallo is answering, cut in: "Wait, wait, sorry, what's a coefficient?" Kopallo stops at once and answers the new question. |
| 1:00 to 1:25 | Label: "Switches language mid-call". | You: "Can we talk in isiZulu?" Kopallo: "One moment, I'm switching language." Then it carries on in isiZulu. You ask something short in isiZulu, then "English please". [Ask a fluent speaker to check the isiZulu before you record.] |
| 1:25 to 1:45 | Label: "Study buddy". | You: "I need to go, can we finish later?" Kopallo offers to call at a time you pick, reads it back, says "Done, I'll call you at [time]. Text CANCEL to stop it." Cut to the phone ringing at that time: "Hi, it's Kopallo, calling you back as you asked! Ready to pick up where we left off?" |
| 1:45 to 1:58 | Label: "Study log, with a yes". | On the callback, Kopallo opens with what you wanted to finish, and mentions the log ("last time we did fractions"). |
| 1:58 to 2:12 | Label: "Reads the room". | Go quiet for 20 seconds (speed it up in the edit, show a timer). Kopallo: a short check-in like "Take your time, I'm here." |
| 2:12 to 2:32 | Label: "Safe to talk". | You (playing a learner, made-up story): "Some older kids keep taking my lunch." Kopallo listens, asks if you're safe, offers an anonymous report, reads it back, files it after your yes, and reads the reference number. |
| 2:32 to 2:50 | Architecture diagram on screen, then the CloudWatch query showing reply speed. | Voice-over: "Twilio ConversationRelay for speech, AWS Lambda and DynamoDB, free AI models with an exact maths checker. Every reply's speed is logged without storing a word a child says. Call it on [number]." |

Tips:

- Do a full practice call first, and look at the `turn_timing` lines to see your real reply speed.
- Keep the callback short in the video: book it a few minutes ahead, inside the callback hours (7:00 to 20:00), and cut straight to the ring.
- Upload to YouTube as **Public** (Unlisted can count as not public), and keep it under 3:00.

---

## Architecture

The same diagram as `docs/architecture.svg`. GitHub draws this Mermaid version on the page.

```mermaid
flowchart LR
  L["Learner<br/>phone or website"] -- "call" --> T["Twilio Voice"]
  L -- "text a photo or CANCEL" --> T
  T -- "POST /voice, /sms,<br/>/callback-answer, /connect-action" --> FU["Lambda Function URL"]
  T <-- "ConversationRelay WebSocket<br/>(speech as text, interrupt, language)" --> AG["API Gateway WebSocket"]
  CR["ConversationRelay<br/>Deepgram listening,<br/>ElevenLabs voices"] -.- T
  FU --> LF["AWS Lambda<br/>kopallo-voice"]
  AG --> LF
  LF <--> DB[("DynamoDB<br/>call state, study log,<br/>callbacks, reports")]
  LF -- "background jobs:<br/>photos, quiet-line check" --> LF
  LF -- "book a callback" --> ES["EventBridge Scheduler"]
  ES -- "at the booked minute" --> LF
  LF -- "place the call" --> T
  LF -- "reply, streamed" --> AI["AI chain<br/>Groq, then OpenRouter,<br/>then Bedrock (optional)"]
  AI -- "tool calls" --> TL["Tools: exact maths checker,<br/>callbacks, languages,<br/>study log, reports"]
  LF -- "logs, no words" --> CW["CloudWatch<br/>turn_timing"]
```
