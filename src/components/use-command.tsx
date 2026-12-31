"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";

/** What a command answers: the refusal's text when it was not done, `false`
 * when it did not run (no wallet), anything else when it went through. */
export type CommandAnswer = void | undefined | boolean | string;

/** One control's commands to the engine: which of its buttons was pressed
 * (`acting`: that one says "Pausando…", the others only wait) and why the
 * last one was refused (`failure`, said under the buttons until the next). */
export function useCommand() {
  const [acting, setActing] = useState<string>();
  const [failure, setFailure] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** True when it went through. */
  async function run(
    name: string,
    send: () => CommandAnswer | Promise<CommandAnswer>,
  ): Promise<boolean> {
    setActing(name);
    setFailure("");
    let answer: CommandAnswer;
    try {
      answer = await send();
    } catch (cause) {
      answer =
        cause instanceof Error ? cause.message : "O pedido não foi concluído.";
    }
    if (alive.current) {
      setActing(undefined);
      if (typeof answer === "string") setFailure(answer);
    }
    return typeof answer !== "string" && answer !== false;
  }
  return { acting, failure, run };
}

/** The refusal, under the buttons that asked. */
export function CommandFailure({ text }: { text: string }) {
  return text ? (
    <small className="field-error command-failure" role="alert">
      {uiText(text)}
    </small>
  ) : null;
}
