import { buttonVariants } from "@repo/design-system";
import { SparklesIcon } from "lucide-react";
import { Link } from "react-router-dom";

export function AgentUILink() {
  return (
    <Link to="agent-ui" className={buttonVariants({ size: "sm", variant: "ghost" })}>
      <SparklesIcon aria-hidden="true" />
      Agent UI
    </Link>
  );
}
