import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoices,
  QuestionnaireChoiceDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@repo/design-system";
import type { FormEvent } from "react";

import type { AskUserInput, AskUserOutput } from "../lib/ask-user";

export function AskUserToolCard({
  input,
  onSubmit,
}: {
  input: AskUserInput;
  onSubmit: (output: AskUserOutput) => void;
}) {
  const items = input.questions.map((question) => ({
    name: question.id,
    required: true,
    choices: question.options.map((choice) => ({ value: choice.label })),
  }));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);

    onSubmit({
      answers: Object.fromEntries(
        input.questions.map((question) => [
          question.id,
          {
            answers: formData
              .getAll(question.id)
              .filter((value): value is string => typeof value === "string")
              .map((value) => value.trim())
              .filter(Boolean),
          },
        ]),
      ),
    });
  }

  return (
    <Questionnaire
      className="max-w-2xl gap-3 rounded-xl border bg-card p-3 text-card-foreground sm:p-4"
      items={items}
      shortcuts="numbers"
      onSubmit={submit}
    >
      {input.questions.length > 1 ? <QuestionnaireProgress aria-label="答题进度" /> : null}
      {input.questions.map((question) => (
        <QuestionnaireItem key={question.id} name={question.id} required className="gap-2.5">
          <QuestionnaireTitle className="mb-0! w-full min-w-0 text-base leading-6 wrap-anywhere">
            <span className="mb-1 block text-xs font-normal text-muted-foreground">{question.header}</span>
            {question.question}
          </QuestionnaireTitle>
          <QuestionnaireChoices className="gap-1">
            {question.options.map((option) => (
              <QuestionnaireChoice
                key={option.label}
                value={option.label}
                className="border-transparent px-2.5 py-2 dark:bg-transparent"
              >
                <span className="type-label wrap-anywhere">{option.label}</span>
                <QuestionnaireChoiceDescription className="text-xs leading-5 wrap-anywhere">
                  {option.description}
                </QuestionnaireChoiceDescription>
              </QuestionnaireChoice>
            ))}
          </QuestionnaireChoices>
          <QuestionnaireInput aria-label="其他" placeholder="输入其他回答…" />
          <QuestionnaireError>请选择或输入一个答案后继续。</QuestionnaireError>
        </QuestionnaireItem>
      ))}
      <QuestionnaireActions>
        <QuestionnairePrevious size="sm">上一步</QuestionnairePrevious>
        <QuestionnaireNext size="sm">下一步</QuestionnaireNext>
        <QuestionnaireSubmit size="sm">提交</QuestionnaireSubmit>
      </QuestionnaireActions>
    </Questionnaire>
  );
}
