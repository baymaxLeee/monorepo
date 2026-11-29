import { useEffect, useRef, type ComponentProps } from "react";
import { useDayPicker, type DayButtonProps } from "react-day-picker";

import { Calendar as RegistryCalendar, CalendarDayButton as RegistryDayButton } from "../shadcn/calendar";

export function CalendarDayButton(props: ComponentProps<typeof RegistryDayButton>) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (props.modifiers.focused) ref.current?.focus();
  }, [props.modifiers.focused]);
  const buttonProps = { ...props, ref };
  return <RegistryDayButton {...buttonProps} />;
}

function DayButton(props: DayButtonProps) {
  const { dayPickerProps } = useDayPicker();
  return <CalendarDayButton locale={dayPickerProps.locale} {...props} />;
}

export function Calendar({ components, ...props }: ComponentProps<typeof RegistryCalendar>) {
  return <RegistryCalendar components={{ DayButton, ...components }} {...props} />;
}
