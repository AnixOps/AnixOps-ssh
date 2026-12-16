import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Overlay } from "@/components/ui/overlay";
import { Tooltip } from "@/components/ui/tooltip";
import { t } from "@/lib/i18n";
import { GROUP_COLORS, cleanName, type TabGroup } from "@/lib/tabGroups";
import type { TabActivity } from "@/lib/tabStatus";
import { cn } from "@/lib/utils";

/** The drag data type of a tab being reordered (the same as in TabBar). */
const TAB_DRAG = "application/x-anixops-tab";

const colorNames = () => t.tabGroupColorNames.split(",");

/** The chip before a group's tabs: its colour, its name, and when folded how many tabs hide in it
 *  and the most urgent status among them. A click folds or unfolds; a right-click edits. */
export function GroupChip({
  group,
  count,
  activity,
  statusDot,
  onToggle,
  onEdit,
  onDropTab,
}: {
  group: TabGroup;
  count: number;
  activity: TabActivity | undefined;
  statusDot: ReactNode;
  onToggle: () => void;
  onEdit: () => void;
  onDropTab: (key: string) => void;
}) {
  const label = group.name || t.tabGroupName;
  const Chevron = group.collapsed ? ChevronRight : ChevronDown;
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="shrink-0"
      style={{ "--tab-group": `var(--${group.color})` } as CSSProperties}
    >
      <Tooltip label={`${label} — ${t.tabGroupChipHint}`}>
        <button
          type="button"
          data-group={group.id}
          data-collapsed={group.collapsed || undefined}
          aria-expanded={!group.collapsed}
          aria-label={t.tabGroupChipAria
            .replace("{name}", label)
            .replace("{n}", String(count))
            .replace("{state}", group.collapsed ? t.tabGroupCollapsedState : t.tabGroupExpanded)}
          onClick={onToggle}
          onContextMenu={(event) => {
            event.preventDefault();
            onEdit();
          }}
          onKeyDown={(event) => {
            if (event.key === "F2") {
              event.preventDefault();
              onEdit();
            }
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(TAB_DRAG)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }}
          onDrop={(event) => {
            const from = event.dataTransfer.getData(TAB_DRAG);
            if (!from) return;
            event.preventDefault();
            onDropTab(from);
          }}
          className={cn(
            "flex h-7 max-w-40 min-w-0 items-center gap-1.5 rounded-pill bg-fill-1 pr-2.5 pl-2 text-callout font-medium text-label-1 transition-colors duration-micro hover:bg-fill-2",
            "ring-2 ring-inset ring-(--tab-group)",
          )}
        >
          <Chevron className="size-3.5 shrink-0 text-label-2" strokeWidth={1.5} />
          <span aria-hidden className="size-2.5 shrink-0 rounded-full bg-(--tab-group)" />
          {group.name && <span className="min-w-0 truncate">{group.name}</span>}
          {group.collapsed && (
            <span className="shrink-0 rounded-pill bg-bg px-1.5 text-callout text-label-2" data-group-count>
              {count}
            </span>
          )}
          {group.collapsed && activity && statusDot}
        </button>
      </Tooltip>
    </motion.div>
  );
}

/** Rename a group, pick its colour, ungroup or close it. */
export function GroupEditor({
  group,
  onEdit,
  onUngroup,
  onCloseGroup,
  onDone,
}: {
  group: TabGroup;
  onEdit: (patch: Partial<Pick<TabGroup, "name" | "color">>) => void;
  onUngroup: () => void;
  onCloseGroup: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState(group.name);
  const committed = useRef(group.name);
  const commit = () => {
    const next = cleanName(name);
    if (next !== committed.current) {
      committed.current = next;
      onEdit({ name: next });
    }
  };
  // Closing by Esc or a click outside keeps what was typed.
  const latest = useRef(commit);
  latest.current = commit;
  useEffect(() => () => latest.current(), []);
  const names = colorNames();
  return (
    <Overlay
      label={t.tabGroupEdit}
      placement="top"
      onDismiss={onDone}
      onSubmit={() => {
        commit();
        onDone();
      }}
      className="w-full max-w-xs"
    >
      <div className="flex flex-col gap-4 p-4">
        <h2 className="text-title-3">{t.tabGroupEdit}</h2>
        <label className="flex flex-col gap-1.5 text-callout text-label-2">
          {t.tabGroupName}
          <Input
            autoFocus
            value={name}
            maxLength={80}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setName(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit();
                onDone();
              }
            }}
          />
        </label>
        <div role="radiogroup" aria-label={t.tabGroupColor} className="flex flex-wrap gap-2">
          {GROUP_COLORS.map((color, index) => (
            <Tooltip key={color} label={names[index] ?? color}>
              <button
                type="button"
                role="radio"
                aria-checked={group.color === color}
                aria-label={names[index] ?? color}
                onClick={() => onEdit({ color })}
                style={{ backgroundColor: `var(--${color})` }}
                className="flex size-7 items-center justify-center rounded-full ring-offset-2 ring-offset-(--bg-elevated) aria-checked:ring-2 aria-checked:ring-label-1"
              >
                {group.color === color && <Check className="size-4 text-on-accent drop-shadow" strokeWidth={2} />}
              </button>
            </Tooltip>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="quiet" size="sm" onClick={onUngroup}>
            {t.tabGroupUngroup}
          </Button>
          <Button type="button" variant="danger" size="sm" onClick={onCloseGroup}>
            {t.tabGroupCloseGroup}
          </Button>
        </div>
      </div>
    </Overlay>
  );
}
