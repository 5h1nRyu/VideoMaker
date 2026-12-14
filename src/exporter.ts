import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExportConfig, FramePlan } from "./config.ts";
import type { ExportManifest } from "./protocol.ts";
import type { VideoInfo } from "./encoder.ts";
import { frameAt, frameFilename, planFrames } from "./config.ts";
import { bounded, openTarget, prepareTarget } from "./browser.ts";
import { encode, validateFrames } from "./encoder.ts";

export type Stage =
  | "queued"
  | "loading"
  | "preparing"
  | "warming"
  | "rendering"
  | "validating"
  | "encoding"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled";
export interface Job {
  id: string;
  createdAt: string;
  updatedAt: string;
  config: ExportConfig;
  stage: Stage;
  pauseState?: "requested" | "paused";
  completedFrames: number;
  warmedFrames: number;
  encodedFrames: number;
  currentFrame?: number;
  manifest?: ExportManifest;
  plan?: FramePlan;
  video?: VideoInfo;
  error?: { stage: Stage; frame?: number; message: string };
  browserVersion?: string;
}
export async function exportJob(
  job: Job,
  directory: string,
  signal: AbortSignal,
  changed: () => Promise<void>,
  checkpoint: () => Promise<void> = async () => {},
) {
  const stage = async (s: Stage) => {
    job.stage = s;
    await changed();
  };
  await stage("loading");
  const target = await openTarget(job.config, signal);
  let pending: Promise<void> | undefined;
  const flush = async () => {
    const write = pending;
    pending = undefined;
    await write;
  };
  try {
    job.browserVersion = target.browser.version();
    job.manifest = target.manifest;
    job.plan = planFrames(job.config, target.manifest);
    await stage("preparing");
    const session = await target.page.context().newCDPSession(target.page);
    // 独立截图会话需同步 Playwright 的设备像素比，否则高分屏截图会退回布局尺寸
    if (job.config.deviceScaleFactor !== 1) {
      await session.send("Emulation.setDeviceMetricsOverride", {
        ...job.config.viewport,
        deviceScaleFactor: job.config.deviceScaleFactor,
        mobile: false,
      });
    }
    await prepareTarget(target.page, job.config, signal);
    target.assertHealthy();
    const framesDir = path.join(directory, "frames");
    await mkdir(framesDir, { recursive: true });
    const firstRenderIndex = target.manifest.supportsSeeking
      ? job.plan.firstIndex
      : 0;
    await target.page.addStyleTag({
      content: "* { caret-color: transparent !important }",
    });
    await stage(job.plan.warmupCount ? "warming" : "rendering");
    for (let index = firstRenderIndex; index < job.plan.endIndex; index++) {
      if (job.pauseState) {
        await flush();
        await checkpoint();
      }
      signal.throwIfAborted();
      job.currentFrame = index;
      if (index === job.plan.firstIndex && job.stage === "warming")
        await stage("rendering");
      await bounded(
        target.page.evaluate(async (frame) => {
          await window.__VIDEO_EXPORT__!.renderFrame(frame);
        }, frameAt(index)),
        job.config.timeoutMs,
        `renderFrame(${index})`,
        signal,
      );
      target.assertHealthy();
      if (index < job.plan.firstIndex) job.warmedFrames++;
      else {
        const { data } = await bounded(
          session.send("Page.captureScreenshot", {
            format: "png",
            optimizeForSpeed: true,
          }),
          job.config.timeoutMs,
          `截图(${index})`,
          signal,
        );
        target.assertHealthy();
        // 最多保留一个写入任务，上一帧落盘后才提交下一帧
        await flush();
        signal.throwIfAborted();
        const file = path.join(framesDir, frameFilename(job.completedFrames));
        pending = writeFile(file, Buffer.from(data, "base64")).then(
          () => {
            job.completedFrames++;
          },
          (error) => {
            job.currentFrame = index;
            throw error;
          },
        );
        // 下一次 flush 负责传播写入异常
        void pending.catch(() => {});
      }
      if ((index + 1) % 30 === 0) await changed();
    }
    await flush();
    await checkpoint();
    job.stage = "validating";
  } finally {
    try {
      await flush();
    } finally {
      await target.close();
    }
  }
  signal.throwIfAborted();
  await encodeJob(job, directory, signal, changed);
}
export async function encodeJob(
  job: Job,
  directory: string,
  signal: AbortSignal,
  changed: () => Promise<void>,
) {
  if (!job.plan) throw new Error("任务没有帧计划，无法重新编码");
  job.currentFrame = undefined;
  job.stage = "validating";
  await changed();
  await validateFrames(
    path.join(directory, "frames"),
    job.config,
    job.plan,
    signal,
  );
  job.stage = "encoding";
  job.encodedFrames = 0;
  await changed();
  job.video = await encode(
    directory,
    job.config,
    job.plan,
    signal,
    (frames) => {
      job.encodedFrames = frames;
    },
    () => {
      job.stage = "verifying";
    },
  );
  job.stage = "completed";
  job.error = undefined;
  await changed();
}
