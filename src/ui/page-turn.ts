// ── Page Turn Animation Engine ──
//
// Realistic book-turning animation with 4 canvases.
// Right page flips up revealing next right underneath,
// then left page swings in from pre-rotated state.
// Supports speed-up: if user clicks again during animation,
// remaining phases complete in 80ms minimum.

const SPEED_UP_MIN_DURATION = 30; // ms

export interface PageTurnConfig {
    animationDuration: number;  // ms per phase (total = 2x this)
    container: HTMLElement;
    leftCurrent: HTMLElement;
    rightCurrent: HTMLElement;
    leftNext: HTMLElement;
    rightNext: HTMLElement;
}

export class PageTurn {
    private _config: PageTurnConfig;
    private _isAnimating = false;
    private _currentPage = 0;
    private _totalPages = 0;
    private _speedUp = false;  // when true, all waits become 80ms

    constructor(config: PageTurnConfig) {
        this._config = config;
        this._setupStyles();
    }

    private _setupStyles(): void {
        const { container, leftCurrent, rightCurrent, leftNext, rightNext } = this._config;

        container.style.cssText = `
            position: relative;
            width: 100%;
            height: 100%;
            perspective: 1200px;
            overflow: hidden;
        `;

        // Current left page - sits on left, swings from right edge
        leftCurrent.style.cssText = `
            position: absolute; left: 0; top: 0;
            width: 50%; height: 100%;
            z-index: 3;
            transform-origin: right center;
            backface-visibility: hidden;
        `;

        // Current right page - sits on right, flips from left edge
        rightCurrent.style.cssText = `
            position: absolute; left: 50%; top: 0;
            width: 50%; height: 100%;
            z-index: 3;
            transform-origin: left center;
            backface-visibility: hidden;
        `;

        // Next left page - underneath, pre-rotated, swings closed
        leftNext.style.cssText = `
            position: absolute; left: 0; top: 0;
            width: 50%; height: 100%;
            z-index: 2;
            transform-origin: right center;
            transform: rotateY(90deg);
            backface-visibility: hidden;
        `;

        // Next right page - underneath, flat, revealed when right flips
        rightNext.style.cssText = `
            position: absolute; left: 50%; top: 0;
            width: 50%; height: 100%;
            z-index: 1;
            transform-origin: left center;
        `;
    }

    getCurrentPage(): number { return this._currentPage; }
    getTotalPages(): number { return this._totalPages; }
    setTotalPages(total: number): void { this._totalPages = total; }
    setCurrentPage(page: number): void { this._currentPage = page; }
    isAnimating(): boolean { return this._isAnimating; }

    private _wait(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private _phaseDuration(): number {
        return this._speedUp ? SPEED_UP_MIN_DURATION : this._config.animationDuration;
    }

    /**
     * If currently animating, speed up all remaining phases to minimum duration.
     * The current phase will complete quickly, then the animation will finish.
     */
    speedUp(): void {
        if (this._isAnimating) {
            this._speedUp = true;
        }
    }

    async nextPage(
        onRender: (leftPage: number, rightPage: number, leftNext: HTMLElement, rightNext: HTMLElement) => Promise<void>
    ): Promise<boolean> {
        if (this._isAnimating) {
            // Speed up the current animation
            this._speedUp = true;
            return false;
        }
        if (this._currentPage + 2 >= this._totalPages) return false;

        this._isAnimating = true;
        this._speedUp = false;
        const { leftCurrent, rightCurrent, leftNext, rightNext } = this._config;

        const newLeft = this._currentPage + 2;
        const newRight = this._currentPage + 3;

        // Phase 1: Pre-load next pages into next canvases
        leftNext.style.transform = 'rotateY(90deg)';
        leftNext.style.zIndex = '4';  // above current pages during animation
        rightNext.style.zIndex = '1';
        rightNext.style.transform = '';
        await onRender(newLeft, newRight, leftNext, rightNext);

        // Phase 2: Flip right page up (reveals rightNext underneath)
        rightCurrent.style.transition = `transform ${this._phaseDuration()}ms ease-in-out`;
        rightCurrent.style.transform = 'rotateY(-180deg)';
        await this._wait(this._phaseDuration());

        // Phase 3: Swing left page closed (from 90deg to 0deg)
        leftNext.style.transition = `transform ${this._phaseDuration()}ms ease-in-out`;
        leftNext.style.transform = 'rotateY(0deg)';
        await this._wait(this._phaseDuration());

        // Phase 4: Re-render FIRST (while pages are still transformed, so the
        // re-render is invisible), then reset transforms.
        this._currentPage = newLeft;
        await onRender(this._currentPage, this._currentPage + 1, leftCurrent, rightCurrent);

        // Now reset transforms - new content is already on canvas
        leftCurrent.style.transform = 'none';
        rightCurrent.style.transform = 'none';
        leftCurrent.style.transition = 'none';
        rightCurrent.style.transition = 'none';
        leftNext.style.transform = 'rotateY(90deg)';
        leftNext.style.transition = 'none';
        rightNext.style.transform = 'none';
        rightNext.style.transition = 'none';

        this._isAnimating = false;
        this._speedUp = false;
        return true;
    }

    async prevPage(
        onRender: (leftPage: number, rightPage: number, leftNext: HTMLElement, rightNext: HTMLElement) => Promise<void>
    ): Promise<boolean> {
        if (this._isAnimating) {
            // Speed up the current animation
            this._speedUp = true;
            return false;
        }
        if (this._currentPage <= 0) return false;

        this._isAnimating = true;
        this._speedUp = false;
        const { leftCurrent, rightCurrent, leftNext, rightNext } = this._config;

        const newLeft = this._currentPage - 2;
        const newRight = this._currentPage - 1;

        // Phase 1: Pre-load prev pages into next canvases
        rightNext.style.transform = 'rotateY(-90deg)';
        rightNext.style.zIndex = '4';  // above current pages during animation
        leftNext.style.zIndex = '1';
        leftNext.style.transform = '';
        await onRender(newLeft, newRight, leftNext, rightNext);

        // Phase 2: Swing left page back (from 0deg to 90deg)
        leftCurrent.style.transition = `transform ${this._phaseDuration()}ms ease-in-out`;
        leftCurrent.style.transform = 'rotateY(90deg)';
        await this._wait(this._phaseDuration());

        // Phase 3: Swing right page closed (from -90deg to 0deg)
        rightNext.offsetHeight; // force reflow so browser registers the -90deg position
        rightNext.style.transition = `transform ${this._phaseDuration()}ms ease-in-out`;
        rightNext.style.transform = 'rotateY(0deg)';
        await this._wait(this._phaseDuration());

        // Phase 4: Re-render FIRST (while pages are still transformed, so the
        // re-render is invisible), then reset transforms.
        this._currentPage = newLeft;
        await onRender(this._currentPage, this._currentPage + 1, leftCurrent, rightCurrent);

        // Now reset transforms - new content is already on canvas
        leftCurrent.style.transform = 'none';
        rightCurrent.style.transform = 'none';
        leftCurrent.style.transition = 'none';
        rightCurrent.style.transition = 'none';
        leftNext.style.transform = 'rotateY(90deg)';
        leftNext.style.transition = 'none';
        rightNext.style.transform = 'none';
        rightNext.style.transition = 'none';

        this._isAnimating = false;
        this._speedUp = false;
        return true;
    }

    async goToPage(
        page: number,
        onRender: (leftPage: number, rightPage: number, leftNext: HTMLElement, rightNext: HTMLElement) => Promise<void>
    ): Promise<void> {
        if (this._isAnimating) return;
        this._currentPage = Math.max(0, Math.min(page, this._totalPages - 1));
        const { leftCurrent, rightCurrent, leftNext, rightNext } = this._config;

        // Reset any leftover transforms and z-indexes from speed-up'd animations
        leftCurrent.style.transform = 'none';
        rightCurrent.style.transform = 'none';
        leftCurrent.style.transition = 'none';
        rightCurrent.style.transition = 'none';
        leftCurrent.style.zIndex = '3';
        rightCurrent.style.zIndex = '3';
        leftNext.style.transform = 'rotateY(90deg)';
        leftNext.style.transition = 'none';
        leftNext.style.zIndex = '1';
        rightNext.style.transform = 'none';
        rightNext.style.transition = 'none';
        rightNext.style.zIndex = '1';

        await onRender(this._currentPage, this._currentPage + 1, leftCurrent, rightCurrent);
    }
}
