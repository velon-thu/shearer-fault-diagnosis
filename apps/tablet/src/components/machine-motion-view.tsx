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

function measured(value: number | null | undefined, precision: number, unit: string) {
  if (value == null) return <span className="model-no-value">—</span>;
  return <>{value.toFixed(precision)}<small>{unit}</small></>;
}

function ArmReadout({ side, arm, previous }: {
  side: "左" | "右";
  arm?: MachineMotion["left"];
  previous?: MachineMotion["left"];
}) {
  const angle = arm?.angleDeg;
  const lastAngle = previous?.angleDeg;
  let trend = "待反馈";
  if (angle != null && lastAngle != null) {
    if (angle > lastAngle) trend = "↑ 上升";
    else if (angle < lastAngle) trend = "↓ 下降";
    else trend = "保持";
  }
  const running = arm?.cutterRunning;
  return (
    <section className="model-readout">
      <header><h3>{side}摇臂</h3><span>{trend}</span></header>
      <dl>
        <div><dt>摆角</dt><dd>{measured(angle, 1, "°")}</dd></div>
        <div><dt>采高</dt><dd>{measured(arm?.heightM, 2, "m")}</dd></div>
      </dl>
      <div className="model-readout-foot">
        <span>{side}滚筒</span>
        <strong className={running === true ? "model-active" : ""}>
          <i />{running == null ? "待反馈" : running ? "截割电机运行" : "截割电机停止"}
        </strong>
      </div>
    </section>
  );
}

const directionText = { left: "← 向左牵引", right: "向右牵引 →", stopped: "静止" };
export default function MachineMotionView() {
  const { status, pose, previous, angles } = useMachineFrame();
  const live = status === "live";
  const current = live ? pose : null;
  const direction = current?.direction;
  return (
    <section className="model-view" aria-label="采煤机模型">
      <div className="model-stage">
        <div className="model-stage-heading">
          <h2>采煤机运行姿态</h2>
          <span className={`model-source ${live ? "model-active" : ""}`} role="status">
            <i />{live ? "运行数据回放" : status === "waiting" ? "等待采集更新" : "数据中断"}
          </span>
        </div>
        <ShearerElevation pose={current} angles={angles} transition={live && previous !== null} />
        <div className="model-caption">
          {live ? "滚筒随截割电机启停，沿截齿方向旋转，转速为示意。"
            : angles.left === null && angles.right === null ? "等待姿态反馈，当前显示参考姿态。"
            : "等待姿态反馈，画面停在上次收到的位置。"}
        </div>
      </div>
      <div className="model-readouts">
        <ArmReadout side="左" arm={current?.left} previous={previous?.left} />
        <section className="model-readout">
          <header><h3>牵引部</h3><span>{direction ? directionText[direction] : "方向待确认"}</span></header>
          <dl>
            <div><dt>行走速度</dt><dd>{measured(current?.speedMmin, 2, "m/min")}</dd></div>
            <div><dt>机身位置</dt><dd>{measured(current?.positionM, 2, "m")}</dd></div>
          </dl>
          <div className={`model-travel ${direction ?? ""}`} aria-hidden="true">
            <b>‹ ‹ ‹</b><i /><b>› › ›</b>
          </div>
        </section>
        <ArmReadout side="右" arm={current?.right} previous={previous?.right} />
      </div>
    </section>
  );
}
