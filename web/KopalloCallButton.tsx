"use client";

/**
 * "Call Kopallo" button for the Kopallo website (Next.js, React).
 *
 * Copy this file into the main app, e.g. kopallo/src/components/KopalloCallButton.tsx,
 * add the dependency with `npm install @twilio/voice-sdk`, and set
 * NEXT_PUBLIC_KOPALLO_VOICE_TOKEN_URL to the Function URL plus /token.
 *
 * The visitor types the access code you give judges and testers; it is kept
 * only for this browser tab. The server checks it before giving a token.
 * During a call the learner can send a photo of their working, and Kopallo
 * talks it through on the call.
 */
import { useEffect, useRef, useState } from "react";
import { Device, type Call } from "@twilio/voice-sdk";

type Status = "idle" | "connecting" | "on-call" | "error";

const TOKEN_URL = process.env.NEXT_PUBLIC_KOPALLO_VOICE_TOKEN_URL ?? "";
const PHOTO_URL = TOKEN_URL.replace(/\/token$/, "/photo");
const CODE_KEY = "kopallo-voice-access-code";

async function fetchToken(accessCode: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "x-kopallo-access": accessCode },
  });
  if (res.status === 403) throw new Error("That access code isn't right.");
  if (res.status === 429) throw new Error("Too many tries. Please wait a while and try again.");
  if (!res.ok) throw new Error("The phone tutor isn't available right now.");
  const body = (await res.json()) as { token?: unknown };
  if (typeof body.token !== "string") throw new Error("The phone tutor isn't available right now.");
  return body.token;
}

export default function KopalloCallButton() {
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [muted, setMuted] = useState(false);
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const token = useRef<string | null>(null);
  const device = useRef<Device | null>(null);
  const call = useRef<Call | null>(null);

  useEffect(() => {
    setCode(sessionStorage.getItem(CODE_KEY) ?? "");
    return () => {
      call.current?.disconnect();
      device.current?.destroy();
    };
  }, []);

  async function start() {
    setError(null);
    setStatus("connecting");
    try {
      sessionStorage.setItem(CODE_KEY, code);
      token.current = await fetchToken(code.trim());
      device.current?.destroy();
      const d = new Device(token.current);
      device.current = d;
      d.on("tokenWillExpire", async () => {
        try {
          token.current = await fetchToken(code.trim());
          d.updateToken(token.current);
        } catch {
          // The call keeps going; only a new call needs a new token.
        }
      });
      const c = await d.connect();
      call.current = c;
      c.on("accept", () => setStatus("on-call"));
      c.on("disconnect", () => {
        setStatus("idle");
        setMuted(false);
        call.current = null;
      });
      c.on("error", () => {
        setError("The call dropped. Please try again.");
        setStatus("error");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setStatus("error");
    }
  }

  function hangUp() {
    call.current?.disconnect();
  }

  async function sendPhoto(file: File) {
    if (!token.current) return;
    setPhotoNote("Sending your photo...");
    try {
      const res = await fetch(PHOTO_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token.current}`, "content-type": file.type },
        body: file,
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setPhotoNote(res.ok ? "Kopallo has your photo." : (body.error ?? "The photo didn't send. Try again."));
    } catch {
      setPhotoNote("The photo didn't send. Try again.");
    }
  }

  function toggleMute() {
    if (!call.current) return;
    const next = !call.current.isMuted();
    call.current.mute(next);
    setMuted(next);
  }

  if (!TOKEN_URL) return null;

  return (
    <div className="kopallo-call">
      {status === "on-call" || status === "connecting" ? (
        <div>
          <p aria-live="polite">{status === "connecting" ? "Calling Kopallo..." : "You're talking to Kopallo."}</p>
          <button type="button" onClick={toggleMute} disabled={status !== "on-call"}>
            {muted ? "Unmute" : "Mute"}
          </button>
          <button type="button" onClick={hangUp}>
            Hang up
          </button>
          {status === "on-call" && (
            <label>
              Send a photo of your working{" "}
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                capture="environment"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void sendPhoto(file);
                  e.target.value = "";
                }}
              />
            </label>
          )}
          {photoNote && <p aria-live="polite">{photoNote}</p>}
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <label>
            Access code{" "}
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" required maxLength={100} />
          </label>
          <button type="submit">Call Kopallo</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <p>Uses your microphone. Calls are limited to 15 minutes.</p>
    </div>
  );
}
