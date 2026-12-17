# Kopallo Voice: what it can do

Kopallo is a maths tutor you phone. This page lists every feature that is live in the code, what it does, and something a learner might say to use it. The last section lists what is off or limited, so nobody promises more than it does.

The number for the demo is **+1 272 398 0306**. Calls go through Twilio ConversationRelay to AWS Lambda; see the README for how it works and SETUP.md for how to turn each part on.

## On every call

| Feature | What it does | A learner might say |
|---|---|---|
| **Maths checking** | Every step the learner says, even one at a time, is checked against the problem by an exact maths checker (mathjs) before Kopallo answers, not by the AI's opinion. Kopallo never praises a wrong step: it says which step slipped and gives a hint, not the answer. | "Two x plus three equals eleven... so two x equals seven." |
| **Remembers the call** | Keeps a running note of what the learner said about themselves on this call (a first name they offered, their grade, topics, the test day) and gives it to the AI on every turn, so it never asks again, even late in a long call. It's kept for the call only and never logged. | "My name's Lerato, I'm in grade 12." |
| **Sounds like a person** | A natural ElevenLabs v4 voice (Twilio's recommended model), short spoken replies with contractions and quick reactions ("Okay," "Nice!"), maths said the way teachers say it ("x squared", "three over four", "minus"), and the first words start before the AI has finished its sentence. | (happens by itself) |
| **Lets you finish** | When a line stops mid-sentence ("I'm in...", "so the answer is,") Kopallo waits a moment for the rest and answers it all together, and when a tool is needed it says "One moment, I'm checking your working." straight away instead of going quiet. | "Hi, my name's Kop, I'm in... grade 12." |
| **Interrupt any time** | Kopallo stops talking the moment the learner speaks, knows how much of its reply they heard, and answers what they said. | "Wait, sorry, what's a coefficient?" |
| **Your language** | Listens for English, isiZulu and Afrikaans from the first word and answers in the language the learner uses. A learner can also ask to switch, more than once in a call. | "Can we talk in isiZulu?" then "Now Afrikaans" then "English please" |
| **Mixed languages** | Follows a learner who mixes English and isiZulu in one sentence, and answers the same way. | "Ngicela ungichazele how do I factorise lokhu" |
| **Teach-back** | After a solved question, Kopallo can ask the learner to explain the method. It checks every step, names the exact step that went wrong and asks them to redo only that step. | "Okay, let me teach it back to you." |
| **Thinking time on the call** | A short in-call timer (20 seconds to 10 minutes). Kopallo goes quiet, then asks how they got on. Speaking early ends it. | "Give me a minute to try it." / "Hold on, give me a sec." |
| **Hang up and call back** | For a wait of 2 minutes or more, Kopallo offers to hang up so the line isn't open while the learner works, then rings back when time's up and marks each answer. "Call me back in 5 minutes" books it straight away. This is done by code, so it works even when the AI is busy. It picks 1.5 minutes a practice question (2 to 15 minutes) or the time the learner asks for (up to 30). | "Give me 5 minutes to work these out." Kopallo: "Sure. Want me to hang up and call you back in 5 minutes to check your answers? It saves call time." |
| **Practice questions** | Up to 10 questions. For solving for x, factorising, quadratic equations and calculus (derivatives, first principles, tangents, turning points, optimisation), code writes and checks them, so they come even when the AI is busy. Other topics are written by the AI and checked by the maths checker; a question that doesn't check out is dropped. One or two are read aloud. For three or more, Kopallo first asks "Shall I text them to this phone, the number ending in ..., or read them out?" and only texts after a yes ("can you text them to my phone?" and "SMS please" count; "read them out" means no). It says "Sent!" only after Twilio has taken the text, and says so if Twilio refuses it. Then it offers to hang up and call back to mark them. | "Give me 10 questions on solving for x." |
| **Work you can hear** | Says what it's doing while a tool runs ("I'm writing those questions now"), and only says it's done once it is. | (happens by itself) |
| **Reads the room** | Notices words like "I'm so stressed" or "this is stupid", listens first, and lets the learner choose when to start on maths. | "I've had a really bad day." |
| **Quiet check** | If the line goes quiet for 20 seconds, it checks in once ("Take your time, I'm here"). | (silence) |
| **Goodbye** | When the learner says bye (English, isiZulu or Afrikaans), Kopallo says a short goodbye in the call's language and hangs up, straight away and without waiting for the AI. If nobody answers its check-in, it says goodbye and hangs up. Leaving counts too, with or without punctuation and said more than once: "I gotta go.", "I have to go. I have to go. I gotta go.", "I need to go now", "let me let you go". If the check misses a goodbye and the AI says one instead ("No problem, you can go... good luck"), Kopallo still hangs up. Saying "bye" or "thanks" back over Kopallo's goodbye doesn't stop the hang-up, but "wait, one more question" does. If Twilio hasn't closed the call 4 seconds after Kopallo ends it, Kopallo ends it through Twilio's API. "Bye, but how do I do number 3?" and "I have to go back to step 2" aren't goodbyes. If a voicemail box or phone menu answers ("If you are satisfied with your message, press 1"), Kopallo hangs up at once, and when the AI itself says it's ending the call, Kopallo hangs up once that's said. A test call placed with Twilio's answering-machine detection hangs up before Kopallo says a word. | "Okay bye, I have to go." / "Sharp, sobonana." |
| **Never "say that again"** | If the AI is busy, Kopallo says "I'm a bit slow right now, give me a few seconds", keeps what the learner said and answers it a few seconds later, so they don't have to repeat themselves. | (happens by itself) |
| **Says it's an AI** | Every greeting says "your AI maths homework buddy", and if asked, Kopallo says it's an AI tutor, never a person. | "Are you a real person?" |
| **Safety first** | If someone is in danger, Kopallo gives the emergency number or the child helpline before anything else. | "Someone is hurting me." |

## With the learner's yes (phone calls)

| Feature | What it does | A learner might say |
|---|---|---|
| **Study buddy call-back** | Books a call for a time the learner picks, reads it back, and opens that call with what they wanted to finish. Text CANCEL to stop it. | "Can you call me back at 4 to finish these?" |
| **Quiz the night before** | Calls the evening before a test and quizzes the learner on the mistakes from this call. | "Call me the night before my test and quiz me." |
| **Call me soon** | A call-back a few minutes away, at any hour. | "Call me in 2 minutes." |
| **Study log** | A dated log of what the learner worked on and how it went, read back on the next call. Up to 12 entries for 30 days, only after the learner says yes. Without one, Kopallo still knows what it texted them before (a study plan, practice questions, a study PDF), and offers a log when asked about last time. | "Yes, add that to my study log." |
| **Memory** | Up to three short notes about the learner's mistakes, used for a warm-up question on the next call. | "Remember I keep forgetting the minus sign." |
| **Forget me** | Deletes the log, the notes, practice sets and every booked call or text at once. | "Forget me." |
| **Recap text** | After the call, a text with the mistake to watch and one checked practice question. | "Yes, text me a recap." |
| **Study pack** | When a learner says they have a test ("I have a maths test next Tuesday", or with no day, "I have a maths test, calculus"), Kopallo offers it straight away, by code, without waiting for the AI. After the yes, code asks only what it doesn't know yet, one short question at a time ("Which day is the test?", "What topics does it cover?", "What time suits you for a daily reminder?"), takes short answers like "Tuesday", "calculus" or "5 pm", says them back ("Tuesday, got it."), and makes the plan itself, with the texted plan link and daily reminders. With a test coming: a day-by-day plan up to the test, a practice sheet with checked answers, and a reminder text at 18:00 the evening before. Dates are worked out by code, not the AI. | "I have a maths test on Friday." |
| **Daily texts and calendar** | One text a day at a time the learner picks (07:00 to 20:00) saying what to practise, until the test. A private link adds the plan to an iPhone, Samsung or Google calendar. STOP ends the texts. | "Text me every day at 5 what to practise." |
| **Study PDF** | A study PDF on a topic: short notes, a worked example, practice questions and a memo on the last page, with any matching real past-paper questions named (never copied). Every answer is checked by the maths checker; for calculus, code makes and checks the questions (derivatives, first principles, tangents, turning points, optimisation). It's texted as a private link after a yes, with no name or number in it, and works for as long as Kopallo keeps memory (`MEMORY_DAYS`). The learner can refine it ("more on turning points", "harder", "fewer questions"), and each refine is a new PDF. Up to 8 a day. | "Make me a calculus study PDF on differentiation." then "Make it harder, with fewer questions." |
| **Past papers** | Finds real questions from the November 2023 and 2024 Grade 12 Paper 1 by calculus topic, says the paper and question number, shares what markers said learners got wrong, and checks the learner's working. It never invents or copies a past-paper question. | "I need past papers for calculus, my weak point is optimisation." |
| **Anonymous bullying report** | Asks what happened, where and when, reads it back, files it after a yes, and gives an 8-digit reference number. A later call can check whether it was read. The report holds no phone number or call ID. | "Some older kids keep taking my lunch." |

## Other ways in

| Feature | What it does |
|---|---|
| **Outbound call** | Kopallo can ring a learner (this is how the demo phone in South Africa is reached today). |
| **Text "call me"** | A learner texts the US number "call me in 10 minutes" and Kopallo rings. |
| **Website call** | A learner calls from a browser, and can tap **Send a photo** to show their working. |
| **Photo by text** | From a US or Canadian phone, a texted photo of the working is read and talked through on the call. A photo sent before a call waits 30 minutes for it. |
| **Missed-call call-back** | Ring a South African number, Kopallo refuses the call so it costs nothing, and rings back about 5 minutes later. |

## Off or limited

- **Setswana is off.** Twilio's listening can't follow Setswana yet, so Kopallo doesn't offer it and says so if asked. isiXhosa and Sesotho aren't offered either.
- **Photos by text only work from US and Canadian phones** (MMS doesn't cross those borders). A South African phone is asked to read its working aloud, or to use the website.
- **Texts to South African phones** come from a random local number, not the US number, so learners should expect that.
- **Texts to US phones need A2P 10DLC registration** for the US number. Until then, calls still work but texts to US phones won't arrive.
- **Texting the US number from South Africa** is unreliable, so "call me" texts are a US feature for now.
- **The missed-call call-back needs a South African Twilio number**, which isn't set up yet.
- **Website calls** have no call-backs, study log, memory or texts, because Kopallo has no phone number to tie them to.
- **Sound detection** (coughs, crying, shouting) isn't built. Mood cues come from the learner's words only.
- **Past papers** cover Grade 12 calculus from the November 2023 and 2024 Paper 1 only. Term tests are set by schools and provinces and aren't public.
- **Practice and check-back limits:** 10 questions a set, 3 practice texts a call, 6 a day; 6 check-back calls a learner a day; call-backs ring 07:00 to 20:00 unless due within 15 minutes.
- **Bullying reports are off** until a review code is set, so a learner is never told an adult reads them when nobody can.
- **isiZulu listening** relies on Twilio's mixed-language listener, which may not hear isiZulu well; Kopallo follows the language once the words it gets back are isiZulu.
- **Free AI models** answer, with exact maths checking on top. Free tiers can be rate limited, and some providers may use prompts for training, so a paid tier is needed before real learners use it.
