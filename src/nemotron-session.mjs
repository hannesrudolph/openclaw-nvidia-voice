// The SDK clears its pre-ready audio queue in close(). If Stop races the first
// handshake, let markReady flush those frames before sending the commit. The
// Gateway retains its relay for five seconds; report a failed drain before it
// expires rather than silently delivering a truncated final under overload.
export function drainOnReady(session, onError) {
  let audio = false;
  let stopped = false;
  let waitingForReady = false;
  let timer;
  return {
    provider: {
      connect: () => session.connect(),
      isConnected: () => session.isConnected(),
      sendAudio(chunk) {
        if (stopped) return;
        if (chunk.length) audio = true;
        session.sendAudio(chunk);
      },
      close() {
        if (stopped) return;
        stopped = true;
        if (audio) {
          timer = setTimeout(() => {
            if (waitingForReady) {
              waitingForReady = false;
              session.close();
            }
            onError?.(new Error('Nemotron could not finalize dictation before the Gateway drain deadline.'));
          }, 4500);
          timer.unref?.();
        }
        waitingForReady = audio && !session.isConnected();
        if (!waitingForReady) session.close();
      },
    },
    ready() {
      if (waitingForReady) {
        waitingForReady = false;
        session.close();
      }
    },
    acknowledged() { clearTimeout(timer); },
  };
}

// Pause/length events may already be on the wire when Stop is clicked. They
// are durable text, but only the explicit commit acknowledges all input.
export const acknowledgesStop = (native, event) => !native || event.reason === 'commit';
