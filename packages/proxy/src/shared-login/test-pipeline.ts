import type { RequestPipeline } from "../proxy/request-pipeline.ts";
import { openSharedPipeline, type SharedPipelineOptions } from "../proxy/server.ts";

/** For tests: the pipeline Shared Login hands requests to, recording nothing by default. */
export async function testPipeline(
  upstreamOrigin: string,
  options: Partial<SharedPipelineOptions> = {},
): Promise<RequestPipeline> {
  const { pipeline } = await openSharedPipeline({
    upstreamOrigin,
    captureSink: { async record() {} },
    ...options,
  });
  return pipeline;
}
