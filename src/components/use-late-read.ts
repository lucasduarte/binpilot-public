"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/terminal-api";

/** Longer than this, a read says it is running; a quick one says nothing. */
const SLOW_MS = 1000;

type State<T> = { path: string; data?: T; failed?: boolean; slow?: boolean };

/** One read that goes with what is on screen (a pool's warnings): its data,
 * or that it is taking long, or that it failed, with a way to try again. */
export function useLateRead<T>(path: string | undefined) {
  const [state, setState] = useState<State<T>>();
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        setState((old) =>
          old?.path === path && (old.data !== undefined || old.failed)
            ? old
            : { path, slow: true },
        ),
      SLOW_MS,
    );
    api<T>(path, undefined, controller.signal)
      .then((data) => setState({ path, data }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ path, failed: true });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, turn]);
  const current = state?.path === path ? state : undefined;
  return {
    data: current?.data,
    slow: !!current?.slow,
    failed: !!current?.failed,
    retry: () => {
      setState(undefined);
      setTurn((n) => n + 1);
    },
  };
}

/** The reads a tap asked for, among those that run by themselves: `asked`
 * from the tap until they end. The tap's own render still has none running,
 * so only the end of one ends the wait. */
export function useAskedRead(reading: boolean) {
  const [asked, setAsked] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (reading) started.current = true;
    else if (started.current) {
      started.current = false;
      setAsked(false);
    }
  }, [reading]);
  return { asked, ask: () => setAsked(true) };
}
