import type { CSSProperties } from "react";
import type { MachineMotion } from "@shearer/contracts";

function Measurement({ label, value, precision, unit }: {
  label: string; value?: number | null; precision: number; unit: string;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value == null ? "—" : <>{value.toFixed(precision)}<small data-unit={unit}>{unit}</small></>}</dd>
    </div>
  );
}

export function ArmReadout({ side, arm, previous, style }: {
  side: "左" | "右"; arm?: MachineMotion["left"]; previous?: MachineMotion["left"]; style: CSSProperties;
}) {
  const angle = arm?.angleDeg;
  const before = previous?.angleDeg;
  const change = angle != null && before != null ? angle - before : 0;
  const running = arm?.cutterRunning;
  const state = running == null ? "unknown" : running ? "running" : "stopped";
  return (
    <section className="arm-readout" aria-label={side + "摇臂"} style={style}>
      <header>
        <h3>
          {side}摇臂
          {change !== 0 && (
            <span className="arm-trend" data-trend={change > 0 ? "up" : "down"} aria-label={change > 0 ? "上升" : "下降"}>
              {change > 0 ? "↑" : "↓"}
            </span>
          )}
        </h3>
        <span className="cutter-state" data-state={state}>
          <i aria-hidden="true" />
          {running == null ? "待反馈" : running ? "滚筒运行" : "滚筒停止"}
        </span>
      </header>
      <dl>
        <Measurement label="采高" value={arm?.heightM} precision={2} unit="m" />
        <Measurement label="摆角" value={angle} precision={1} unit="°" />
      </dl>
    </section>
  );
}

const travelArrow = { left: "←", right: "→", stopped: "■" };
const travelText = { left: "向左牵引", right: "向右牵引", stopped: "静止" };

export function TravelReadout({ pose, status, style }: {
  pose: MachineMotion | null; status: "waiting" | "live" | "offline"; style: CSSProperties;
}) {
  const direction = pose?.direction;
  const label = direction ? travelText[direction]
    : status === "offline" ? "数据中断" : status === "waiting" ? "等待反馈" : "方向待确认";
  const tone = direction ?? (status === "offline" ? "offline" : "unknown");
  return (
    <section className="travel-readout" aria-label="牵引部" style={style}>
      <div className="travel-inner">
        <div className="travel-state" data-direction={tone} role="status">
          <span className="travel-arrow" aria-hidden="true">{direction ? travelArrow[direction] : "…"}</span>
          <span>{label}</span>
        </div>
        <dl>
          <Measurement label="行走速度" value={pose?.speedMmin} precision={2} unit="m/min" />
          <Measurement label="机身位置" value={pose?.positionM} precision={2} unit="m" />
        </dl>
      </div>
    </section>
  );
}
