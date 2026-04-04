import { chromium, Browser, BrowserContext, Page, type Cookie } from "playwright";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import Browserbase from "@browserbasehq/sdk";
import { logger } from "@/lib/logger";
import { env } from "@/env";

const CONCURRENCY = 3;

class Semaphore {
  private queue: (() => void)[] = [];
  private running = 0;

  constructor(private max: number) {}

  async acquire(): Promise<void> {
    if (this.running < this.max) {
      this.running++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.running++;
  }

  release(): void {
    this.running--;
    const next = this.queue.shift();
    if (next) next();
  }
}

class BrowserPool {
  private browser: Browser | null = null;
  private semaphore = new Semaphore(CONCURRENCY);
  private launching = false;
  private launchQueue: (() => void)[] = [];

  private async launch(): Promise<void> {
    if (this.launching) {
      await new Promise<void>((resolve) => this.launchQueue.push(resolve));
      return;
    }
    this.launching = true;
    try {
      const bb = new Browserbase({ apiKey: env.BROWSERBASE_API_KEY });
      const session = await bb.sessions.create({ projectId: env.BROWSERBASE_PROJECT_ID });
      this.browser = await chromium.connectOverCDP(session.connectUrl);
      this.browser.on("disconnected", () => {
        logger.warn("browserbase session disconnected — will reconnect on next acquire");
        this.browser = null;
      });
      logger.info({ sessionId: session.id }, "browser connected via Browserbase");
    } finally {
      this.launching = false;
      this.launchQueue.forEach((r) => r());
      this.launchQueue = [];
    }
  }

  private async ensureBrowser(): Promise<Browser> {
    if (!this.browser) await this.launch();
    return this.browser!;
  }

  private async createContext(cookies?: Cookie[]): Promise<BrowserContext> {
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      viewport: { width: 1366, height: 768 },
      locale: "en-US",
      timezoneId: "Asia/Kolkata",
    });
    if (cookies?.length) await context.addCookies(cookies);
    return context;
  }

  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    await this.semaphore.acquire();
    const context = await this.createContext();
    const page = await context.newPage();
    try {
      return await fn(page);
    } finally {
      await context.close().catch(() => {});
      this.semaphore.release();
    }
  }

  async withAuthenticatedPage<T>(cookies: Cookie[], fn: (page: Page) => Promise<T>): Promise<T> {
    await this.semaphore.acquire();
    const context = await this.createContext(cookies);
    const page = await context.newPage();
    try {
      return await fn(page);
    } finally {
      await context.close().catch(() => {});
      this.semaphore.release();
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

export const browserPool = new BrowserPool();
