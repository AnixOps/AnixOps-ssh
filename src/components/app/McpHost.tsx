import { AnimatePresence } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/form";
import { Overlay } from "@/components/ui/overlay";
import { t } from "@/lib/i18n";
import { offersRun, type McpApproval, type McpDecision } from "@/lib/mcp";
import {
  mcpApprovalReply,
  mcpBridgeReply,
  onMcpApproval,
  onMcpApprovalCancel,
  onMcpDriven,
  onMcpRequest,
} from "@/lib/mcpBackend";
import { handleBridge, type BridgeDeps } from "@/lib/mcpBridge";
import { markDriven } from "@/lib/mcpDriven";

const detailTitle = (tool: string) =>
  tool === "run_command" ? t.mcpApprovalRun : tool === "send_input" ? t.mcpApprovalInput : tool === "write_file" ? t.mcpApprovalWrite : null;

/** Lives in the app shell: answers the MCP server's questions about the open
 *  terminals, shows which terminal an AI client is operating, and asks the
 *  user to approve what a client wants to do. */
export function McpHost({ deps }: { deps: BridgeDeps }) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [queue, setQueue] = useState<McpApproval[]>([]);

  useEffect(
    () =>
      onMcpRequest((request) => {
        handleBridge(request.op, request.params ?? {}, depsRef.current)
          .then((result) => mcpBridgeReply(request.id, result, null))
          .catch((reason) => mcpBridgeReply(request.id, null, reason instanceof Error ? reason.message : String(reason)));
      }),
    [],
  );
  useEffect(() => onMcpDriven((sessionId, client) => markDriven(sessionId, client)), []);
  useEffect(() => onMcpApproval((approval) => setQueue((items) => [...items.filter((i) => i.id !== approval.id), approval])), []);
  useEffect(() => onMcpApprovalCancel((id) => setQueue((items) => items.filter((item) => item.id !== id))), []);

  const current = queue[0];
  const answer = (decision: McpDecision) => {
    if (!current) return;
    mcpApprovalReply(current.id, decision);
    setQueue((items) => items.filter((item) => item.id !== current.id));
  };

  return (
    <AnimatePresence>
      {current && <ApprovalDialog key={current.id} approval={current} more={queue.length - 1} onAnswer={answer} />}
    </AnimatePresence>
  );
}

function ApprovalDialog({
  approval,
  more,
  onAnswer,
}: {
  approval: McpApproval;
  more: number;
  onAnswer: (decision: McpDecision) => void;
}) {
  const title = t.mcpApprovalTitle
    .replace("{client}", approval.client || t.mcpUnknownClient)
    .replace("{host}", approval.host);
  const label = detailTitle(approval.tool);
  return (
    <Overlay role="alertdialog" labelledBy="mcp-approval-title" onDismiss={() => onAnswer("deny")} dismissOnOutside={false} className="max-w-md p-6">
      <h2 id="mcp-approval-title" className="text-title-3 break-words">
        {title}
      </h2>
      {label ? (
        <>
          <p className="mt-3 text-callout text-label-2">{label}</p>
          <pre
            data-mcp-detail
            className="selectable mt-1.5 max-h-40 overflow-auto rounded-sm bg-fill-1 p-3 font-mono text-callout break-all whitespace-pre-wrap text-label-1"
          >
            {approval.detail}
          </pre>
        </>
      ) : (
        <p className="mt-3 text-callout text-label-2">{t.mcpApprovalOpen}</p>
      )}
      {approval.production && (
        <Notice tone="warning" className="mt-3">
          {t.mcpApprovalProduction}
        </Notice>
      )}
      <p className="mt-3 text-callout text-label-3">
        {t.mcpApprovalTimeout}
        {more > 0 ? ` ${t.mcpApprovalMore.replace("{n}", String(more))}` : ""}
      </p>
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" autoFocus onClick={() => onAnswer("deny")}>
          {t.mcpDeny}
        </Button>
        {offersRun(approval) && (
          <Button type="button" variant="secondary" onClick={() => onAnswer("run")}>
            {t.mcpAllowRun}
          </Button>
        )}
        <Button type="button" variant="primary" onClick={() => onAnswer("once")}>
          {t.mcpAllowOnce}
        </Button>
      </div>
    </Overlay>
  );
}
