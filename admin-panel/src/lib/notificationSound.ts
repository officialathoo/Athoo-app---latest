// A short system-style alert, generated locally. Browser audio autoplay rules
// require a prior user gesture. No network requests or tracking.
export function createNotificationSound() {
  let context: AudioContext | undefined;
  async function unlock() {
    if (typeof AudioContext === "undefined") return false;
    try {
      context ??= new AudioContext();
      if (context.state !== "running") await context.resume();
      return context.state === "running";
    } catch { return false; }
  }
  function play() {
    if (!context || context.state !== "running") return false;
    const now = context.currentTime;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.type = "sine";
    tone.frequency.setValueAtTime(740, now);
    tone.frequency.setValueAtTime(990, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.085, now + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.23);
    tone.connect(gain); gain.connect(context.destination);
    tone.start(now); tone.stop(now + 0.25);
    tone.onended = () => { tone.disconnect(); gain.disconnect(); };
    return true;
  }
  return { unlock, play, dispose: () => { void context?.close().catch(() => undefined); context = undefined; } };
}
