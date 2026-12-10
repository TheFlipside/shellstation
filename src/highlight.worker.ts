import { HighlightEngine } from "./highlightEngine";
import type { HighlightAnswer, HighlightRequest } from "./highlightedOutput";

/**
 * Runs the rules of one highlight profile, apart from the window. A rule that
 * never finishes keeps this thread and nothing else; the window ends it
 * (`highlightedOutput.ts`).
 */

// The app's TypeScript library is the window's, where `self` is a window.
const worker = self as unknown as {
  onmessage: ((event: MessageEvent<HighlightRequest>) => void) | null;
  postMessage: (answer: HighlightAnswer) => void;
};

let engine: HighlightEngine | null = null;

worker.onmessage = ({ data }) => {
  if (data.kind === "rules") {
    engine = new HighlightEngine(data.rules);
    worker.postMessage({ kind: "ready" });
    return;
  }
  const onRule = (index: number): void => {
    worker.postMessage({ kind: "rule", index });
  };
  const text = engine ? engine.process(data.text, onRule) : data.text;
  worker.postMessage({ kind: "done", text });
};
