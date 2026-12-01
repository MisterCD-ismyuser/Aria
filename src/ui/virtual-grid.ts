import { applyScrollbar } from "./scrollbar.js";

export interface VirtualGridMetrics {
    total: number;
    columns: number;
    rowHeight: number;
    startIndex: number;
    endIndex: number;
    startRow: number;
    endRow: number;
    renderMs: number;
    domRows: number;
}

export interface VirtualGridOptions {
    scroller: HTMLElement;
    content?: HTMLElement;
    overscan?: number;
    gap?: number;
    customScrollbar?: boolean;
    scrollbarAlignEl?: HTMLElement | null;
    estimateRowHeight?: (columns: number, template: string) => number;
    renderRow: (row: HTMLElement, startIndex: number, endIndex: number, columns: number) => void;
    onMetrics?: (metrics: VirtualGridMetrics) => void;
}

function columnsFromTemplate(template: string): number {
    const parts = template.trim().split(/\s+/).filter(Boolean);
    return Math.max(1, parts.length);
}

function firstTrackWidth(template: string): number {
    const match = template.match(/([\d.]+)px/);
    return match ? parseFloat(match[1]) : 0;
}

export class VirtualGrid {
    private scroller: HTMLElement;
    private content: HTMLElement;
    private usingPage: boolean;
    private overscan: number;
    private gap: number;
    private estimateRowHeight: (columns: number, template: string) => number;
    private renderRow: VirtualGridOptions["renderRow"];
    private onMetrics?: VirtualGridOptions["onMetrics"];
    private spacer: HTMLDivElement;
    private total = 0;
    private columns = 1;
    private template = "1fr";
    private rowHeight = 240;
    private measured = false;
    private frame = 0;
    private destroyed = false;
    private resizeObserver: ResizeObserver | null = null;
    private rowResizeObserver: ResizeObserver | null = null;
    private scrollbar: ReturnType<typeof applyScrollbar> | null = null;
    private debugName: string;
    private debugCount = 0;
    private readonly handleScroll = () => this.paint();
    private readonly handleResize = () => this.schedule(true);

    constructor(options: VirtualGridOptions) {
        this.scroller = options.scroller;
        this.content = options.content || options.scroller;
        this.usingPage = this.scroller !== this.content;
        this.debugName = (options.content || options.scroller).id
            || (options.content || options.scroller).className
            || "grid";
        this.overscan = Math.max(0, options.overscan ?? 6);
        this.gap = Math.max(0, options.gap ?? 12);
        this.estimateRowHeight = options.estimateRowHeight || ((_columns, template) => {
            const width = firstTrackWidth(template) || 240;
            return width + 72;
        });
        this.renderRow = options.renderRow;
        this.onMetrics = options.onMetrics;
        this.rowHeight = this.estimateRowHeight(1, "1fr");

        this.content.style.position = "relative";
        this.content.style.overflowAnchor = "none";
        if (!this.usingPage) {
            this.scroller.style.overflowX = "hidden";
            this.scroller.style.overscrollBehavior = "contain";
            if (options.customScrollbar !== false) {
                this.scrollbar = applyScrollbar(this.scroller, null, 0, 'aria-scrollbar-main', options.scrollbarAlignEl || null);
            }
        }
        this.spacer = document.createElement("div");
        this.spacer.className = "vg-spacer";
        this.spacer.style.gridColumn = "1 / -1";
        this.spacer.style.pointerEvents = "none";
        this.content.appendChild(this.spacer);

        this.scroller.addEventListener("scroll", this.handleScroll, { passive: true });
        window.addEventListener("resize", this.handleResize);

        if (typeof ResizeObserver !== "undefined") {
            this.resizeObserver = new ResizeObserver(() => {
                this.debug("resize-observer");
                this.schedule(true);
            });
            this.resizeObserver.observe(this.scroller);
        }
        if (typeof ResizeObserver !== "undefined") {
            this.rowResizeObserver = new ResizeObserver(() => {
                this.debug("row-resize-observer");
                this.measureRow();
            });
        }
    }

    setTotal(total: number, resetScroll = false): void {
        this.total = Math.max(0, total);
        if (resetScroll) this.scroller.scrollTop = 0;
        this.measured = false;
        this.schedule(true);
    }

    refresh(): void {
        this.measured = false;
        this.schedule(true);
    }

    scrollToIndex(index: number): void {
        if (this.total <= 0) return;
        const target = Math.max(0, Math.min(this.total - 1, index));
        const row = Math.floor(target / this.columns);
        const current = this.contentOffset();
        this.setContentOffset(row * this.rowHeight, current);
        this.paint();
    }

    getScrollTop(): number {
        return this.scroller.scrollTop;
    }

    setScrollTop(value: number): void {
        this.scroller.scrollTop = value;
        this.paint();
    }

    destroy(): void {
        this.destroyed = true;
        if (this.frame) cancelAnimationFrame(this.frame);
        this.scroller.removeEventListener("scroll", this.handleScroll);
        window.removeEventListener("resize", this.handleResize);
        this.resizeObserver?.disconnect();
        this.rowResizeObserver?.disconnect();
        this.scrollbar?.destroy();
        this.content.querySelectorAll(".vg-row").forEach((row) => row.remove());
        this.spacer.remove();
    }

    private debug(label: string, ...args: unknown[]): void {
        this.debugCount++;
        if (this.debugCount > 200 && this.debugCount % 40 !== 0) return;
        console.log(`[aria-player][VGrid ${this.debugName}]`, label, ...args);
    }

    private schedule(reanchor: boolean): void {
        if (this.destroyed) return;
        this.debug("schedule", { reanchor });
        if (this.frame) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.layout(reanchor);
        });
    }

    private contentOffset(): number {
        if (!this.usingPage) return this.scroller.scrollTop;
        const top = this.scroller.getBoundingClientRect().top;
        const contentTop = this.content.getBoundingClientRect().top;
        return Math.max(0, top - contentTop);
    }

    private setContentOffset(offset: number, current: number): void {
        if (!this.usingPage) {
            this.scroller.scrollTop = offset;
        } else {
            this.scroller.scrollTop += offset - current;
        }
    }

    private layout(reanchor: boolean): void {
        if (this.destroyed) return;
        this.debug("layout-start", {
            reanchor, total: this.total, rowHeight: this.rowHeight,
            columns: this.columns, scrollTop: this.scroller.scrollTop,
            clientHeight: this.scroller.clientHeight,
            scrollHeight: this.scroller.scrollHeight,
        });
        const computed = getComputedStyle(this.content);
        const template = computed.gridTemplateColumns;
        const nextTemplate = template && template !== "none" ? template : "1fr";
        const templateChanged = nextTemplate !== this.template;
        this.template = nextTemplate;
        const nextColumns = columnsFromTemplate(this.template);
        const oldRowHeight = this.rowHeight;
        const oldColumns = this.columns;
        const oldScroll = this.contentOffset();
        const oldRow = oldRowHeight > 0 ? Math.floor(oldScroll / oldRowHeight) : 0;
        const offset = oldRowHeight > 0 ? oldScroll - oldRow * oldRowHeight : 0;
        const anchorIndex = oldRow * oldColumns;

        this.columns = nextColumns;
        if (templateChanged) this.measured = false;
        this.updateSpacer();
        if (reanchor && this.total > 0) {
            const nextRow = Math.floor(anchorIndex / this.columns);
            const nextOffset = nextRow * this.rowHeight + Math.min(offset, this.rowHeight);
            this.setContentOffset(nextOffset, oldScroll);
        }
        this.debug("layout-end", {
            columns: this.columns, rowHeight: this.rowHeight,
            clientHeight: this.scroller.clientHeight,
            scrollHeight: this.scroller.scrollHeight,
        });
        this.paint(true);
    }

    private paint(allowMeasure = false): void {
        if (this.destroyed) return;
        const started = performance.now();
        const scrollTop = this.contentOffset();
        const viewportHeight = this.scroller.clientHeight;
        const rows = Math.ceil(this.total / this.columns);
        const startRow = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.overscan);
        const endRow = Math.min(
            rows,
            Math.ceil((scrollTop + viewportHeight) / this.rowHeight) + this.overscan,
        );
        const startIndex = startRow * this.columns;
        const endIndex = Math.min(this.total, endRow * this.columns);

        this.content.querySelectorAll(".vg-row").forEach((row) => row.remove());
        const computed = getComputedStyle(this.content);
        const left = parseFloat(computed.paddingLeft) || 0;
        const right = parseFloat(computed.paddingRight) || 0;
        const top = parseFloat(computed.paddingTop) || 0;
        const fragment = document.createDocumentFragment();
        for (let rowIndex = startRow; rowIndex < endRow; rowIndex++) {
            const row = document.createElement("div");
            row.className = "vg-row";
            row.style.position = "absolute";
            row.style.left = `${left}px`;
            row.style.right = `${right}px`;
            row.style.top = `${top + rowIndex * this.rowHeight}px`;
            row.style.display = "grid";
            row.style.gridTemplateColumns = this.template;
            row.style.gap = `${this.gap}px`;
            row.style.justifyContent = computed.justifyContent;
            row.style.overflow = "hidden";
            row.style.minWidth = "0";
            row.style.boxSizing = "border-box";
            this.renderRow(
                row,
                rowIndex * this.columns,
                Math.min(this.total, (rowIndex + 1) * this.columns),
                this.columns,
            );
            fragment.appendChild(row);
        }
        this.content.appendChild(fragment);
        this.rowResizeObserver?.disconnect();
        const firstRow = this.content.querySelector<HTMLElement>(".vg-row");
        if (firstRow) this.rowResizeObserver?.observe(firstRow);

        if (allowMeasure && !this.measured) {
            const sample = this.content.querySelector<HTMLElement>(".vg-row");
            const measuredHeight = sample?.getBoundingClientRect().height || 0;
            this.measured = true;
            if (measuredHeight > 0) {
                const nextHeight = measuredHeight + this.gap;
                if (Math.abs(nextHeight - this.rowHeight) > 0.5) {
                    const anchorRow = Math.floor(scrollTop / this.rowHeight);
                    const anchorOffset = scrollTop - anchorRow * this.rowHeight;
                    const anchorIndex = anchorRow * this.columns;
                    this.rowHeight = nextHeight;
                    this.updateSpacer();
                    const nextRow = Math.floor(anchorIndex / this.columns);
                    this.setContentOffset(
                        nextRow * this.rowHeight + Math.min(anchorOffset, this.rowHeight),
                        scrollTop,
                    );
                    this.paint();
                    return;
                }
            }
        }

        this.onMetrics?.({
            total: this.total,
            columns: this.columns,
            rowHeight: this.rowHeight,
            startIndex,
            endIndex,
            startRow,
            endRow,
            renderMs: performance.now() - started,
            domRows: this.content.querySelectorAll(".vg-row").length,
        });
    }

    private measureRow(): void {
        if (this.destroyed) return;
        const sample = this.content.querySelector<HTMLElement>(".vg-row");
        const height = sample?.getBoundingClientRect().height || 0;
        if (height <= 0) return;
        const nextHeight = height + this.gap;
        this.debug("measure-row", {
            height, nextHeight, rowHeight: this.rowHeight,
            scrollTop: this.scroller.scrollTop,
        });
        if (Math.abs(nextHeight - this.rowHeight) <= 0.5) return;
        const scrollTop = this.contentOffset();
        const anchorRow = Math.floor(scrollTop / this.rowHeight);
        const anchorOffset = scrollTop - anchorRow * this.rowHeight;
        const anchorIndex = anchorRow * this.columns;
        this.rowHeight = nextHeight;
        this.measured = true;
        this.updateSpacer();
        const nextRow = Math.floor(anchorIndex / this.columns);
        this.setContentOffset(
            nextRow * this.rowHeight + Math.min(anchorOffset, this.rowHeight),
            scrollTop,
        );
        this.paint();
    }

    private updateSpacer(): void {
        const rows = Math.ceil(this.total / this.columns);
        this.spacer.style.height = `${rows * this.rowHeight}px`;
    }
}
