import { ToolJsonBlock } from "@repo/ai-elements";

import { type AskUserInput, parseAskUserOutput } from "../lib/ask-user";

export function AskUserAnsweredCard({ input, output }: { input: AskUserInput; output: unknown }) {
  const parsed = parseAskUserOutput(output);
  if (!parsed) {
    return <ToolJsonBlock value={output} />;
  }
  return (
    <div className="max-w-2xl space-y-3 rounded-xl border bg-card px-4 py-3 text-card-foreground">
      {input.questions.map((question) => {
        const answer = parsed.answers[question.id];
        return answer ? (
          <div key={question.id} className="space-y-1">
            <div className="text-xs leading-5 wrap-anywhere text-muted-foreground">{question.question}</div>
            <div className="text-sm leading-5 font-medium wrap-anywhere whitespace-pre-wrap">
              {answer.answers.join("、")}
            </div>
          </div>
        ) : null;
      })}
    </div>
  );
}
