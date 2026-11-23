"use client";

import { MachineMotionSchema, createApiSuccessResponseSchema, type MachineMotion } from "@shearer/contracts";
import { useEffect, useState } from "react";
import { resolveHttpBase } from "@/lib/api-base";
import { ShearerElevation } from "./shearer-elevation";
import "./machine-motion.css";

const responseSchema = createApiSuccessResponseSchema(MachineMotionSchema.nullable());
type Frame = {
  status: "waiting" | "live" | "offline";
  pose: MachineMotion | null;
  previous: MachineMotion | null;
  // Freeze each joint at its last measured angle if that sensor drops out.
  angles: { left: number | null; right: number | null };
};

function useMachineFrame() {
  const [frame, setFrame] = useState<Frame>({
    status: "waiting", pose: null, previous: null, angles: { left: null, right: null },
  });

  useEffect(() => {
    let generation = 0;
    let request: AbortController | undefined;
    let nextPoll: number;
    let previous: MachineMotion | null = null;
    const disconnect = () => {
      previous = null;
      setFrame((last) => ({ ...last, status: "offline", previous: null }));
    };
    const poll = async (session: number) => {
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 2400);
      try {
        const res = await fetch(`${resolveHttpBase()}/api/machine-motion`, {
          signal: controller.signal, cache: "no-store",
        });
        if (!res.ok) throw new Error(String(res.status));
        const { data } = responseSchema.parse(await res.json());
        if (session !== generation) return;
        if (!data) {
          disconnect();
        } else if (data.sequence !== previous?.sequence) {
          // The API has already checked that the shared-memory writer is advancing.
          const prior = previous && previous.sequence < data.sequence ? previous : null;
          setFrame((last) => ({
            status: "live", pose: data, previous: prior,
            angles: {
              left: data.left.angleDeg ?? prior?.left.angleDeg ?? last.angles.left,
              right: data.right.angleDeg ?? prior?.right.angleDeg ?? last.angles.right,
            },
          }));
          previous = data;
        }
      } catch {
        if (session === generation) disconnect();
      } finally {
        clearTimeout(timeout);
        if (session === generation) nextPoll = window.setTimeout(() => void poll(session), 900);
      }
    };
    const stop = () => {
      generation += 1;
      clearTimeout(nextPoll);
      request?.abort();
      previous = null;
    };
    const onVisibility = () => {
      stop();
      setFrame((last) => ({ ...last, status: "waiting", previous: null }));
      if (!document.hidden) void poll(generation);
    };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return frame;
}

export default function MachineMotionView() {
  const { status, pose, previous, angles } = useMachineFrame();
  return (
    <section className="model-view" aria-label="采煤机模型">
      <ShearerElevation pose={status === "live" ? pose : null} status={status} previous={previous} angles={angles} />
    </section>
  );
}
