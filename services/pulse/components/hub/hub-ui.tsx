/**
 * Hub UI primitives (Fleet, Spend, Queue, Projects, Admin): re-exported from the shared Pulse UI module
 * (components/shared/pulse-ui.tsx, #2299) so all hub imports and rendered markup remain unchanged.
 */
export {
  cell,
  cellLabels,
  ExportLink,
  ExtLink,
  Flag,
  labelCells,
  Notice as HubNotice,
  PageHeader as HubHeader,
  REQUEST_STATUS_LABELS,
  requestStatusLabel,
  rowCls,
  StackTable as HubTable,
  StateBadge,
  TabLinks as HubTabs,
  toneOf,
} from '@/components/shared/pulse-ui';
