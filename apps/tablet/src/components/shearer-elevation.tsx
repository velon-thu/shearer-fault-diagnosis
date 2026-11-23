import { memo, useLayoutEffect, useRef, useState } from "react";
import type { MachineMotion } from "@shearer/contracts";
import body from "./shearer-art/body.webp";
import covers from "./shearer-art/covers.webp";
import arm from "./shearer-art/arm-shell.webp";
import drum from "./shearer-art/drum-rim.webp";
import origins from "./shearer-art/origins.json";
import { ArmReadout, TravelReadout } from "./machine-motion-readouts";
import { ScraperConveyor } from "./scraper-conveyor";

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
// Frame the entire drum sweep once. Telemetry moves joints within this frame.
const sceneTop = hinge.y - reach;
const sceneHeight = 2 * reach;
const travelReadoutY = 752; // Below the low end of the sloped conveyor.
const centerX = (hinge.x + rightHingeX) / 2;
const halfHingeSpacing = centerX - hinge.x;

function rimCenter(degrees: number) {
  const radians = degrees * Math.PI / 180;
  const dx = rim.x - hinge.x;
  const dy = rim.y - hinge.y;
  return {
    x: hinge.x + dx * Math.cos(radians) - dy * Math.sin(radians),
    y: hinge.y + dx * Math.sin(radians) + dy * Math.cos(radians),
  };
}

// At the top corners the readouts can share space with the circular drum sweep.
function fitScene(width: number, height: number, cardWidth: number, cardHeight: number, footerHeight: number) {
  const gap = 8;
  const labelBand = cardHeight + gap;
  // A 45° tangent bounds the swept circle beside each upper card.
  const diagonal = halfHingeSpacing + (Math.SQRT2 - 1) * reach;
  const scaleFor = (h: number) => {
    const above = (h - labelBand) / sceneHeight;
    const beside = Math.min(h / sceneHeight, (h + width / 2 - cardWidth - labelBand) / (sceneHeight + diagonal));
    return Math.max(0, Math.min(width / sceneWidth, Math.max(above, beside)));
  };
  let scale = scaleFor(height);
  // At ±90° a drum center can pass its hinge by the small artwork alignment offset.
  const armLength = Math.hypot(hinge.x - rim.x, hinge.y - rim.y);
  const inboard = Math.abs(rimCenter(90 - referenceAngle).x - hinge.x);
  const centerGap = 2 * (halfHingeSpacing - inboard - rim.radius - 10) * scale - gap;
  const belowRail = (hinge.y + reach - travelReadoutY) * scale;
  const tuckFooter = centerGap >= 280 && footerHeight + gap <= belowRail;
  const footerWidth = Math.min(width, 680, tuckFooter ? centerGap : width);
  const footerBand = tuckFooter ? 0 : footerHeight + gap;
  if (!tuckFooter) scale = scaleFor(height - footerBand);

  const headroom = Math.min(labelBand, Math.max(0, cardWidth + labelBand - width / 2 + diagonal * scale));
  const labelTop = Math.max(0, (height - headroom - sceneHeight * scale - footerBand) / 2);
  const modelTop = labelTop + headroom;
  const neutralX = width / 2 - (halfHingeSpacing + armLength) * scale;
  const cornerX = width / 2 - diagonal * scale + headroom - labelBand - cardWidth / 2;
  const labelX = Math.max(cardWidth / 2, Math.min(neutralX, headroom >= labelBand ? neutralX : cornerX));
  const footerTop = modelTop + (tuckFooter ? travelReadoutY - sceneTop : sceneHeight) * scale + gap;
  return { width, scale, modelTop, labelTop, labelX, cardHeight, cardWidth, footerTop, footerWidth };
}

function leaderPath(layout: ReturnType<typeof fitScene>, center: ReturnType<typeof rimCenter>, side: Side) {
  const left = side === "left";
  const x = left ? layout.labelX : layout.width - layout.labelX;
  const y = layout.labelTop + layout.cardHeight / 2;
  const drumX = layout.width / 2 + (left ? 1 : -1) * (center.x - centerX) * layout.scale;
  const drumY = layout.modelTop + (center.y - sceneTop) * layout.scale;
  const dx = drumX - x;
  const dy = drumY - y;
  const boxEdge = Math.min(layout.cardWidth / (2 * Math.abs(dx)), layout.cardHeight / (2 * Math.abs(dy)));
  const rimEdge = 1 - (rim.radius * layout.scale + 2) / Math.hypot(dx, dy);
  return {
    d: `M ${x + dx * boxEdge} ${y + dy * boxEdge} L ${x + dx * rimEdge} ${y + dy * rimEdge}`,
    end: { x: x + dx * rimEdge, y: y + dy * rimEdge },
  };
}

function Leader({ layout, center, side }: { layout: ReturnType<typeof fitScene>; center: ReturnType<typeof rimCenter>; side: Side }) {
  const { d, end } = leaderPath(layout, center, side);
  return <><path d={d} /><circle cx={end.x} cy={end.y} r={4.5} /></>;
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

export const ShearerElevation = memo(function ShearerElevation({ pose, angles, previous, status }: {
  previous: MachineMotion | null;
  status: "waiting" | "live" | "offline";
  pose: MachineMotion | null;
  angles: { left: number | null; right: number | null };
}) {
  const left = (angles.left ?? referenceAngle) - referenceAngle;
  const right = (angles.right ?? referenceAngle) - referenceAngle;
  const l = rimCenter(left);
  const r = rimCenter(right);
  const viewport = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<ReturnType<typeof fitScene> | null>(null);
  useLayoutEffect(() => {
    const el = viewport.current;
    const card = el?.querySelector<HTMLElement>(".arm-readout");
    const footer = el?.querySelector<HTMLElement>(".travel-readout");
    if (!el || !card || !footer) return;
    const fit = () => setLayout(fitScene(el.clientWidth, el.clientHeight, card.offsetWidth,
      card.offsetHeight, footer.offsetHeight));
    fit();
    const observer = new ResizeObserver(fit);
    for (const element of [el, card, footer]) observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className={`model-elevation${pose && previous ? " model-tracking" : ""}`}>
      <div ref={viewport} className="model-viewport">
        <div className="model-sheet" style={{ width: sceneWidth, height: sceneHeight, top: layout?.modelTop,
          transform: `translateX(-50%) scale(${layout?.scale ?? 0})` }}>
          <div className="model-parts" style={{ left: reach - hinge.x, top: -sceneTop }}
            role="img" aria-label="采煤机与滑靴下方的刮板运输机，左右摇臂和滚筒按反馈独立运动">
            <ScraperConveyor pose={pose} />
            <Layer name="body" />
            <PhotoArm side="left" degrees={left} running={pose?.left.cutterRunning === true} />
            <PhotoArm side="right" degrees={right} running={pose?.right.cutterRunning === true} />
            <Layer name="covers" />
          </div>
        </div>
        {layout && <svg className="model-leaders" aria-hidden="true">
          <Leader layout={layout} center={l} side="left" />
          <Leader layout={layout} center={r} side="right" />
        </svg>}
        <ArmReadout side="左" arm={pose?.left} previous={previous?.left}
          style={{ left: layout?.labelX, top: layout?.labelTop }} />
        <ArmReadout side="右" arm={pose?.right} previous={previous?.right}
          style={{ left: layout ? layout.width - layout.labelX : undefined, top: layout?.labelTop }} />
        <TravelReadout pose={pose} status={status} style={{ top: layout?.footerTop, width: layout?.footerWidth }} />
      </div>
    </div>
  );
});
