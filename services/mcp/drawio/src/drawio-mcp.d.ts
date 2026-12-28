declare module '@drawio/mcp/src/repair-xml.js' {
  export function repairDiagramXml(xml: string): {
    xml: string;
    repaired?: boolean;
    changes?: string[];
  };
}

declare module '@drawio/mcp/src/xml-check.js' {
  export function assertWellFormed(text: string): void;
  export function wellFormedError(text: string): string | null;
}
