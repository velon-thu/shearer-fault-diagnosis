import { memo, useLayoutEffect, useRef } from "react";
import type { MachineMotion } from "@shearer/contracts";
import body from "./shearer-art/body.webp";
import covers from "./shearer-art/covers.webp";
import arm from "./shearer-art/arm-shell.webp";
import drum from "./shearer-art/drum-rim.webp";
import origins from "./shearer-art/origins.json";

const artwork = { body, covers, "arm-shell": arm, "drum-rim": drum };
let prepared = false;

export function prepareShearerArtwork() {
  if (prepared) return;
  prepared = true;
  for (const asset of Object.values(artwork)) {
    const image = new Image();
    image.decoding = "async";
    image.src = asset.src;
    void image.decode().catch(() => { prepared = false; });
  }
}

function Layer({ name, transform }: { name: keyof typeof artwork; transform?: string }) {
  const { x, y } = origins[name];
  const { src, width, height } = artwork[name];
  return <img src={src} alt="" draggable={false} width={width} height={height}
    style={{ transform: `${transform ?? ""} translate(${x}px, ${y}px)` }} />;
}

type Side = "left" | "right";
// 两侧共用近侧摇臂的原图像素。hinge 是机身铰点，axle 是端盖轴心，rim 是齿圈投影中心。
const hinge = { x: 501, y: 488 };
const rightHingeX = 1316;
const axle = { x: 233, y: 385 };
const rim = { x: 181, y: 364, aspect: 1.044, tilt: -64, radius: 192 };
const mirror = `translateX(${hinge.x + rightHingeX}px) scaleX(-1)`;
const referenceAngle = Math.atan2(hinge.y - axle.y, hinge.x - axle.x) * 180 / Math.PI;
const reach = Math.ceil(Math.hypot(hinge.x - rim.x, hinge.y - rim.y) + rim.radius + 10);

const sceneWidth = rightHingeX - hinge.x + 2 * reach;

function rimHeight(degrees: number) {
  const radians = degrees * Math.PI / 180;
  return hinge.y + (rim.x - hinge.x) * Math.sin(radians) + (rim.y - hinge.y) * Math.cos(radians);
}

function PhotoArm({ side, degrees, running }: { side: Side; degrees: number; running: boolean }) {
  return (
    <div data-side={side} style={{ transform: side === "right" ? mirror : undefined }}>
      <div className="model-arm" style={{
        transformOrigin: `${hinge.x}px ${hinge.y}px`,
        transform: `rotate(${degrees}deg)`,
      }}>
        <div style={{ transform: `translate(${rim.x}px, ${rim.y}px) rotate(${rim.tilt}deg) scaleX(${rim.aspect})` }}>
          {/* 左侧沿齿尖逆时针转。右侧连同齿形一起镜像，屏幕上呈顺时针。 */}
          <div className={`model-drum${running ? " is-running" : ""}`}>
            <Layer name="drum-rim" transform={`scaleX(${1 / rim.aspect}) rotate(${-rim.tilt}deg) translate(${-rim.x}px, ${-rim.y}px)`} />
          </div>
        </div>
        <Layer name="arm-shell" />
      </div>
    </div>
  );
}

export const ShearerElevation = memo(function ShearerElevation({ pose, angles, transition }: {
  transition: boolean;
  pose: MachineMotion | null;
  angles: { left: number | null; right: number | null };
}) {
  const left = (angles.left ?? referenceAngle) - referenceAngle;
  const right = (angles.right ?? referenceAngle) - referenceAngle;
  const l = rimHeight(left);
  const r = rimHeight(right);
  const top = Math.min(132, l - rim.radius - 10, r - rim.radius - 10);
  const bottom = Math.max(740, l + rim.radius + 10, r + rim.radius + 10);
  const sceneHeight = bottom - top;
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const fit = () => {
      const scale = Math.min(el.clientWidth / sceneWidth, el.clientHeight / sceneHeight);
      el.style.setProperty("--model-scale", String(scale));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sceneHeight]);

  return (
    <div ref={viewport} className={`model-elevation${transition ? " model-tracking" : ""}`} role="img"
      aria-label="点检仪采煤机模型，左右摇臂和滚筒按反馈独立运动">
      <div className="model-sheet" style={{ width: sceneWidth, height: sceneHeight }}>
        <div className="model-parts" style={{ left: reach - hinge.x, top: -top }}>
          <Layer name="body" />
          <PhotoArm side="left" degrees={left} running={pose?.left.cutterRunning === true} />
          <PhotoArm side="right" degrees={right} running={pose?.right.cutterRunning === true} />
          <Layer name="covers" />
        </div>
      </div>
    </div>
  );
});
