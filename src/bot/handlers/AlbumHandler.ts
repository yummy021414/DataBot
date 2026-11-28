import { Context, Markup } from 'telegraf';
import { ErrorLogger } from '../../utils/errorLogger';
import { AlbumDataValidator } from '../../utils/albumValidator';
import qrcode from 'qrcode';
import fs from 'fs';
import path from 'path';
import { BotMode, UserSession } from '../../types';
import { v4 as uuidv4 } from 'uuid';
import { config, isAdminUser, isSuperAdmin } from '../../config';
import { SearchHandler } from './SearchHandler';
import https from 'https';
import axios from 'axios';

const MAX_GROUPS = 20;
const ALBUM_EXPIRE_DAYS = 3;

export class AlbumHandler {
  /** 相册公网地址：未配 HTTPS 证书时强制 http，避免生成 https 打不开 */
  private static getAlbumBaseUrl(): string {
    let domain = (process.env.DOMAIN || 'http://localhost:3000').trim().replace(/\/+$/, '');
    // 默认强制 http；以后上了证书可设 ALBUM_FORCE_HTTP=0
    if (process.env.ALBUM_FORCE_HTTP !== '0') {
      domain = domain.replace(/^https:\/\//i, 'http://');
    }
    if (!/^https?:\/\//i.test(domain)) {
      domain = `http://${domain}`;
    }
    return domain;
  }

  private static albumTimeouts: Map<number, NodeJS.Timeout> = new Map(); // 兼容旧逻辑
  /** key = `${userId}:${groupKey}` — 按 Telegram 相册分组收齐 */
  private static albumGroupTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private static albumReadyTimeouts: Map<number, NodeJS.Timeout> = new Map();
  /** 仅保留底部一条汇总卡；更新时删旧发新，不编辑上方旧消息 */
  private static albumStatusMsgId: Map<number, number> = new Map();
  private static albumStatusDebounce: Map<number, NodeJS.Timeout> = new Map();
  /** 连发关键词时串行入队，避免并发改 session 丢组 */
  private static albumKeywordChain: Map<number, Promise<void>> = new Map();
  /** 防抖汇总前暂存提示（未找到/刚加入等） */
  private static albumStatusPendingNote: Map<number, string> = new Map();
  private static readonly GROUP_SETTLE_MS = 1600;
  /** 停手后再汇总一次（主要给最后一组 pending 收尾） */
  private static readonly READY_MS = 2500;
  private static httpsAgent = new https.Agent({ rejectUnauthorized: false });

  private static clearAlbumTimers(userId: number): void {
    const old = this.albumTimeouts.get(userId);
    if (old) {
      clearTimeout(old);
      this.albumTimeouts.delete(userId);
    }
    const ready = this.albumReadyTimeouts.get(userId);
    if (ready) {
      clearTimeout(ready);
      this.albumReadyTimeouts.delete(userId);
    }
    for (const key of Array.from(this.albumGroupTimeouts.keys())) {
      if (key.startsWith(`${userId}:`)) {
        clearTimeout(this.albumGroupTimeouts.get(key)!);
        this.albumGroupTimeouts.delete(key);
      }
    }
    const deb = this.albumStatusDebounce.get(userId);
    if (deb) {
      clearTimeout(deb);
      this.albumStatusDebounce.delete(userId);
    }
  }

  private static countAlbumFiles(groups: any[]): number {
    return (groups || []).reduce((n, g) => n + ((g.files && g.files.length) || 0), 0);
  }

  /** 资料 caption 里可能有非法 UTF-16/控制字符，Telegram 会报 text must be encoded in UTF-8 */
  private static sanitizeTelegramText(text: string): string {
    if (text == null) return '';
    const out: string[] = [];
    const s = String(text);
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < s.length) {
          const next = s.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            out.push(s[i], s[i + 1]);
            i++;
            continue;
          }
        }
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) continue;
      if (code === 0) continue;
      if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
      if (code === 0x7f) continue;
      out.push(s[i]);
    }
    let result = out.join('');
    result = Buffer.from(result, 'utf8').toString('utf8');
    if (result.length > 3900) result = result.slice(0, 3900) + '…';
    return result;
  }

  private static escapeHtml(text: string): string {
    return this.sanitizeTelegramText(String(text))
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private static formatAlbumCollectStatusBrief(session: UserSession, extraNote?: string): string {
    const groupCount = (session.albumGroups || []).length;
    const fileCount = this.countAlbumFiles(session.albumGroups || []);
    let text =
      `✅ <b>已收录 ${groupCount} 组</b>（共 ${fileCount} 个文件，上限 ${MAX_GROUPS} 组）\n\n` +
      `可继续发关键词或图片；点下方「完成生成」出链接。`;
    if (extraNote) text += `\n\n${this.escapeHtml(extraNote)}`;
    return text;
  }

  private static formatAlbumCollectStatus(session: UserSession, extraNote?: string): string {
    const groups = session.albumGroups || [];
    const groupCount = groups.length;
    const fileCount = this.countAlbumFiles(groups);

    if (groupCount === 0) {
      return (
        `📭 <b>暂未收录资料</b>（上限 ${MAX_GROUPS} 组）\n\n` +
        `${extraNote ? this.escapeHtml(extraNote) : '请发送关键词或图片。'}\n\n` +
        `可连续连发关键词（与搜索/发布相同）；底部会更新进度。`
      );
    }

    const lines = groups.slice(-8).map((g: any, i: number) => {
      const idx = Math.max(0, groupCount - groups.slice(-8).length) + i + 1;
      const t = this.sanitizeTelegramText(String(g.caption || '')).replace(/\s+/g, ' ').trim();
      const short = t.length > 36 ? t.slice(0, 36) + '…' : t;
      const safe = this.escapeHtml(short || '(无文案)');
      return `${idx}. ${(g.files || []).length}个文件 — <i>${safe}</i>`;
    });
    const more = groupCount > 8 ? `\n…前面还有 ${groupCount - 8} 组` : '';
    let text =
      `✅ <b>已收录 ${groupCount} 组</b>（共 ${fileCount} 个文件，上限 ${MAX_GROUPS} 组）\n\n` +
      `<b>最近各组：</b>\n${lines.join('\n')}${more}\n\n` +
      `可继续发关键词或图片；点下方「完成生成」出链接。`;
    if (extraNote) text += `\n\n${this.escapeHtml(extraNote)}`;
    return this.sanitizeTelegramText(text);
  }

  /**
   * 底部只留一条汇总：新发成功后再删上一条（不编辑旧卡，避免卡片堆在上面要爬楼）。
   */
  private static async upsertAlbumCollectStatus(
    telegram: any,
    chatId: number,
    userId: number,
    session: UserSession,
    extraNote?: string
  ): Promise<void> {
    const markup = Markup.inlineKeyboard([
      [
        Markup.button.callback('✅ 完成生成', 'finish_album'),
        Markup.button.callback('❌ 取消', 'cancel_album_maker')
      ]
    ]);
    const oldId = this.albumStatusMsgId.get(userId);

    const trySend = async (text: string): Promise<number | null> => {
      const safeText = this.sanitizeTelegramText(text);
      const sent = await telegram.sendMessage(chatId, safeText, {
        parse_mode: 'HTML',
        reply_markup: markup.reply_markup
      });
      return sent?.message_id ?? null;
    };

    let text = this.formatAlbumCollectStatus(session, extraNote);
    try {
      let msgId: number | null = null;
      try {
        msgId = await trySend(text);
      } catch (e1: any) {
        const err1 = String(e1?.message || e1);
        console.warn(`[相册] 详细汇总发送失败，改发简版: ${err1}`);
        text = this.formatAlbumCollectStatusBrief(session, extraNote);
        msgId = await trySend(text);
      }
      if (!msgId) return;

      if (oldId && oldId !== msgId) {
        try {
          await telegram.deleteMessage(chatId, oldId);
        } catch {
          // 旧卡删失败也不影响，新卡已在底部
        }
      }
      this.albumStatusMsgId.set(userId, msgId);
      console.log(
        `[相册] 汇总已更新(底部单卡) 用户=${userId} 组=${(session.albumGroups || []).length} 文件=${this.countAlbumFiles(session.albumGroups || [])}`
      );
    } catch (e: any) {
      console.error('[相册] 发送收集进度失败:', e?.message || e);
    }
  }

  /** 每组入册后防抖刷新进度（连发关键词/多组图时合并成底部一条） */
  private static scheduleAlbumCollectStatus(
    telegram: any,
    chatId: number,
    userId: number,
    userSessions: Map<number, UserSession>,
    db: any,
    extraNote?: string
  ): void {
    if (extraNote) this.appendAlbumStatusNote(userId, extraNote);
    const existing = this.albumStatusDebounce.get(userId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(async () => {
      this.albumStatusDebounce.delete(userId);
      try {
        const session = userSessions.get(userId) || await db.getUserSession(userId);
        if (!session || session.mode !== BotMode.AlbumMaker) return;
        const note = this.albumStatusPendingNote.get(userId);
        this.albumStatusPendingNote.delete(userId);
        const groupCount = session.albumGroups?.length || 0;
        if (groupCount === 0 && !note) return;
        userSessions.set(userId, session);
        await this.upsertAlbumCollectStatus(telegram, chatId, userId, session, note);
      } catch (err: any) {
        console.error('[相册] 防抖汇总失败:', err?.message || err);
      }
    }, 600);
    this.albumStatusDebounce.set(userId, timer);
  }

  private static appendAlbumStatusNote(userId: number, note: string): void {
    const prev = this.albumStatusPendingNote.get(userId);
    this.albumStatusPendingNote.set(userId, prev ? `${prev}\n${note}` : note);
  }

  /** 关键词连发：排队处理，不阻塞收下一条消息 */
  private static runAlbumKeywordSerial(userId: number, task: () => Promise<void>): void {
    const prev = this.albumKeywordChain.get(userId) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this.albumKeywordChain.set(userId, next);
    void next.finally(() => {
      if (this.albumKeywordChain.get(userId) === next) {
        this.albumKeywordChain.delete(userId);
      }
    });
  }

  private static resolveAlbumScopeUserId(userId: number): number | undefined {
    if (isSuperAdmin(userId)) return undefined;
    if (isAdminUser(userId)) return userId;
    return config.superAdminId;
  }

  private static addKeywordBatchesToAlbum(
    session: UserSession,
    keyword: string,
    mediaItems: any[]
  ): { added: number; totalBatches: number } {
    const batches: { [key: string]: any[] } = {};
    mediaItems.forEach((m: any) => {
      const bId = m.batchId || 'legacy';
      if (!batches[bId]) batches[bId] = [];
      batches[bId].push(m);
    });

    const batchIds = Object.keys(batches);
    let added = 0;
    for (let i = 0; i < batchIds.length; i++) {
      if ((session.albumGroups || []).length >= MAX_GROUPS) break;
      const batchItems = batches[batchIds[i]];
      const mainCaption = batchItems.find((m: any) => m.caption)?.caption || `${keyword} 资料包`;
      if (!session.albumGroups) session.albumGroups = [];
      session.albumGroups.push({
        id: `group_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        caption: mainCaption,
        files: batchItems.map((m: any) => ({
          id: m.file_id,
          type: m.file_type === 'photo' ? 'photo' : 'video'
        }))
      } as any);
      added++;
    }
    return { added, totalBatches: batchIds.length };
  }

  // 全局下载槽位：多人同时做相册时，限制总并发，避免把线路打爆；数据仍按人隔离不会串
  private static globalActiveDownloads = 0;
  private static globalDownloadWaiters: Array<() => void> = [];

  private static getGlobalDownloadLimit(): number {
    return Math.max(4, parseInt(process.env.ALBUM_GLOBAL_DOWNLOAD_LIMIT || '30', 10) || 30);
  }

  private static async acquireGlobalDownloadSlot(): Promise<void> {
    const limit = this.getGlobalDownloadLimit();
    if (this.globalActiveDownloads < limit) {
      this.globalActiveDownloads++;
      return;
    }
    await new Promise<void>(resolve => this.globalDownloadWaiters.push(resolve));
    this.globalActiveDownloads++;
  }

  private static releaseGlobalDownloadSlot(): void {
    this.globalActiveDownloads = Math.max(0, this.globalActiveDownloads - 1);
    const next = this.globalDownloadWaiters.shift();
    if (next) next();
  }

  /**
   * 把 pending 打成相册组。
   * - 传 groupKey：只冲这一组（连甩多组时用）
   * - 不传：按 groupKey 逐个冲完剩余（点「完成生成」时用）
   */
  private static flushPendingToGroup(session: UserSession, groupKey?: string): number {
    if (!session.pendingAlbumMedia || session.pendingAlbumMedia.length === 0) return 0;
    if (!session.albumGroups) session.albumGroups = [];

    const keys = groupKey
      ? [groupKey]
      : Array.from(new Set(session.pendingAlbumMedia.map((m: any) => m.groupKey || 'legacy')));

    let flushed = 0;
    for (const key of keys) {
      if (session.albumGroups.length >= MAX_GROUPS) {
        session.pendingAlbumMedia = session.pendingAlbumMedia.filter((m: any) => m.groupKey !== key);
        continue;
      }
      const items = session.pendingAlbumMedia.filter((m: any) => (m.groupKey || 'legacy') === key);
      if (items.length === 0) continue;

      const groupNum = session.albumGroups.length + 1;
      const filesWithTypes = items.map((m: any) => ({
        id: m.fileId,
        type: m.mediaType === 'photo' ? 'photo' : 'video'
      }));
      const mainCaption = items.find((m: any) => m.caption)?.caption || `第 ${groupNum} 组资料`;

      session.albumGroups.push({
        id: `group_${key}_${Date.now()}`,
        caption: mainCaption,
        files: filesWithTypes
      } as any);
      session.pendingAlbumMedia = session.pendingAlbumMedia.filter((m: any) => (m.groupKey || 'legacy') !== key);
      flushed++;
    }
    return flushed;
  }

  static clearAlbumSessionState(userId: number): void {
    this.clearAlbumTimers(userId);
    this.albumStatusMsgId.delete(userId);
    this.albumStatusPendingNote.delete(userId);
    this.albumKeywordChain.delete(userId);
  }

  static async handleStart(ctx: Context, db: any, userSessions?: Map<number, UserSession>): Promise<void> {
    const userId = ctx.from?.id;
    if (!userId) return;

    const access = await db.checkAlbumAccess(userId);
    if (!access.hasAccess) {
      if (ctx.callbackQuery) await ctx.answerCbQuery('请先联系管理员开通网页相册').catch(() => {});
      else await ctx.reply('🔒 网页相册需要管理员授权后才能使用。');
      return;
    }

    const isAdmin = isAdminUser(userId);

    const session: UserSession = {
      userId,
      mode: BotMode.AlbumMaker,
      step: 'waiting_album_name',
      albumGroups: [],
      pendingAlbumMedia: []
    };

    await db.saveUserSession(userId, session);
    if (userSessions) userSessions.set(userId, session);
    this.clearAlbumSessionState(userId);

    const buttons = [
      [Markup.button.callback('🗂️ 我的相册', 'my_albums')],
      [Markup.button.callback('❌ 退出模式', 'cancel_album_maker')]
    ];

    if (isAdmin) {
      buttons.unshift([Markup.button.callback('👤 授权用户使用相册', 'admin_album_auth')]);
      if (isSuperAdmin(userId)) {
        buttons.unshift([Markup.button.callback('👥 查看所有用户相册', 'all_user_albums')]);
      }
    }

    const keyboard = Markup.inlineKeyboard(buttons);

    const welcomeMsg =
      '🖼️ <b>开启网页相册制作</b>\n\n' +
      `💡 相册生成后保留 <b>${ALBUM_EXPIRE_DAYS} 天</b>，到期自动清除\n` +
      `📦 单次最多 <b>${MAX_GROUPS}</b> 组资料\n\n` +
      '第一步：请先为这个相册起个名字（仅供自己查看识别）：';

    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
      await ctx.editMessageText(welcomeMsg, { parse_mode: 'HTML', ...keyboard });
    } else {
      await ctx.reply(welcomeMsg, { parse_mode: 'HTML', ...keyboard });
    }
  }

  static async handleNameInput(
    ctx: Context,
    db: any,
    session: UserSession,
    userSessions?: Map<number, UserSession>
  ): Promise<void> {
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : '';
    if (!text || text.length > 30) {
      await ctx.reply('❌ 名字不能为空且不能超过30个字，请重新输入：');
      return;
    }

    session.albumName = text;
    session.step = 'waiting_keyword';
    await db.saveUserSession(session.userId, session);
    if (userSessions) userSessions.set(session.userId, session);

    await ctx.reply(
      `✅ 已设置相册名称：<b>${text}</b>\n\n` +
      '现在请开始发送资料：\n' +
      '1️⃣ <b>发送关键词</b>：从资料库同步（与搜索/发布相同，可连写、空格分隔、连续连发）\n' +
      '2️⃣ <b>直接发送照片/视频</b>：手动分批制作\n\n' +
      '💡 <b>制作规则</b>：\n' +
      '• 关键词示例：优米樊樊 / 优米 樊樊 / 一行连发多个词\n' +
      '• 可连续快速发送，底部会更新「已收录 N 组」\n' +
      `• 单次最多 <b>${MAX_GROUPS}</b> 组资料。\n` +
      '• 点下方「完成生成」即可出链接；相册 3 天后自动清除。',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ 完成生成并获取链接', 'finish_album')],
          [Markup.button.callback('❌ 退出模式', 'cancel_album_maker')]
        ])
      }
    );
  }

  /** 从资料库按关键词同步到相册（支持连写/空格/连续连发，逻辑同搜索发布） */
  static async handleKeyword(ctx: Context, db: any, userSessions: Map<number, UserSession>, rawInput: string): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!userId || !chatId) return;

    // 不 await 整条链路，避免连发时被 Telegram API 卡住
    this.runAlbumKeywordSerial(userId, () =>
      this.processAlbumKeywords(ctx, db, userSessions, rawInput, userId, chatId)
    );
  }

  private static async processAlbumKeywords(
    ctx: Context,
    db: any,
    userSessions: Map<number, UserSession>,
    rawInput: string,
    userId: number,
    chatId: number
  ): Promise<void> {
    const session = userSessions.get(userId) || await db.getUserSession(userId);
    if (!session || session.mode !== BotMode.AlbumMaker) return;

    if (!session.albumGroups) session.albumGroups = [];

    if (session.albumGroups.length >= MAX_GROUPS) {
      this.scheduleAlbumCollectStatus(
        ctx.telegram, chatId, userId, userSessions, db,
        `⚠️ 已达 ${MAX_GROUPS} 组上限，请点「完成生成」。`
      );
      return;
    }

    const scopeUserId = this.resolveAlbumScopeUserId(userId);
    const knownKeywords = await db.getAllKeywords(scopeUserId);
    let keywords = SearchHandler.parseSearchKeywords(rawInput, knownKeywords);
    if (keywords.length === 0) {
      keywords = [rawInput.trim()].filter(Boolean);
    }

    const notes: string[] = [];
    let anyAdded = false;

    for (const kw of keywords) {
      if ((session.albumGroups || []).length >= MAX_GROUPS) {
        notes.push(`⚠️ 已达 ${MAX_GROUPS} 组上限，后续关键词已跳过。`);
        break;
      }

      const mediaItems = await db.getMediaByKeyword(kw, scopeUserId);
      if (mediaItems.length === 0) {
        notes.push(`❌ 未找到「${kw}」`);
        continue;
      }

      const { added, totalBatches } = this.addKeywordBatchesToAlbum(session, kw, mediaItems);
      if (added > 0) {
        anyAdded = true;
        notes.push(`✅ 「${kw}」+${added} 组`);
      }
      if (totalBatches > added) {
        notes.push(`⚠️ 「${kw}」共 ${totalBatches} 组，仅加入 ${added} 组（上限）`);
      }
    }

    userSessions.set(userId, session);
    await db.saveUserSession(userId, session);

    const summary = notes.length > 0
      ? notes.join('\n')
      : (anyAdded ? undefined : `❌ 输入「${rawInput.trim()}」未匹配到资料`);

    // 关键词：立刻更新底部汇总（不要防抖；否则用户马上点「完成生成」会清掉定时器，永远看不到反馈）
    const deb = this.albumStatusDebounce.get(userId);
    if (deb) {
      clearTimeout(deb);
      this.albumStatusDebounce.delete(userId);
    }
    console.log(
      `[相册] 关键词入册 用户=${userId} 输入="${rawInput}" 当前 ${session.albumGroups?.length || 0} 组`
    );
    await this.upsertAlbumCollectStatus(ctx.telegram, chatId, userId, session, summary);
  }

  static async handleMediaMessage(ctx: Context, mediaType: string, userSessions: Map<number, UserSession>, db: any): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!userId || !chatId) return;

    const session = userSessions.get(userId) || await db.getUserSession(userId);
    if (!session || session.mode !== BotMode.AlbumMaker) return;

    if (!session.pendingAlbumMedia) session.pendingAlbumMedia = [];
    if (!session.albumGroups) session.albumGroups = [];

    // 已满 20 组且当前没有进行中的待分批，拒绝新资料
    if (session.albumGroups.length >= MAX_GROUPS && session.pendingAlbumMedia.length === 0) {
      await this.upsertAlbumCollectStatus(
        ctx.telegram,
        chatId,
        userId,
        session,
        `⚠️ 已达 ${MAX_GROUPS} 组上限，请点「完成生成」。`
      );
      return;
    }

    let fileId: string | undefined;
    let caption: string | undefined;
    const message = ctx.message as any;
    const mediaGroupId = message?.media_group_id ? String(message.media_group_id) : undefined;
    const messageId = typeof message?.message_id === 'number' ? message.message_id : undefined;

    if (ctx.message) {
      if (mediaType === 'photo' && message.photo) {
        fileId = message.photo[message.photo.length - 1].file_id;
        caption = message.caption;
      } else if (mediaType === 'video' && message.video) {
        fileId = message.video.file_id;
        caption = message.caption;
      }
    }

    if (!fileId) return;

    // 按 Telegram 相册 ID 分组；单图各自一组，连甩多组也不会并在一起
    const groupKey = mediaGroupId || `single_${messageId || Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    session.pendingAlbumMedia.push({ fileId, mediaType, caption, groupKey, mediaGroupId: mediaGroupId || null });
    userSessions.set(userId, session);
    await db.saveUserSession(userId, session);

    const groupTimerKey = `${userId}:${groupKey}`;
    const existingGroupTimer = this.albumGroupTimeouts.get(groupTimerKey);
    if (existingGroupTimer) clearTimeout(existingGroupTimer);

    const groupTimer = setTimeout(async () => {
      this.albumGroupTimeouts.delete(groupTimerKey);
      try {
        let currentSession = userSessions.get(userId) || await db.getUserSession(userId);
        if (!currentSession?.pendingAlbumMedia?.length) return;
        if (!currentSession.albumGroups) currentSession.albumGroups = [];

        if (currentSession.albumGroups.length >= MAX_GROUPS) {
          currentSession.pendingAlbumMedia = currentSession.pendingAlbumMedia.filter((m: any) => m.groupKey !== groupKey);
          userSessions.set(userId, currentSession);
          await db.saveUserSession(userId, currentSession);
          return;
        }

        const n = this.flushPendingToGroup(currentSession, groupKey);
        if (n <= 0) return;
        userSessions.set(userId, currentSession);
        await db.saveUserSession(userId, currentSession);
        console.log(`📦 [相册分组] 用户 ${userId} 组 ${groupKey} 已入册，当前 ${currentSession.albumGroups.length}/${MAX_GROUPS}`);
        await this.upsertAlbumCollectStatus(ctx.telegram, chatId, userId, currentSession);
      } catch (err: any) {
        console.error(`[相册模式] ❌ 分组打包失败:`, err.message);
      }
    }, this.GROUP_SETTLE_MS);
    this.albumGroupTimeouts.set(groupTimerKey, groupTimer);

    // 停手后再汇总一次，确保最后一组 pending 也进册且底部有「完成生成」按钮
    const existingReady = this.albumReadyTimeouts.get(userId);
    if (existingReady) clearTimeout(existingReady);
    const readyTimer = setTimeout(async () => {
      this.albumReadyTimeouts.delete(userId);
      try {
        await new Promise(r => setTimeout(r, this.GROUP_SETTLE_MS + 200));
        let currentSession = userSessions.get(userId) || await db.getUserSession(userId);
        if (!currentSession || currentSession.mode !== BotMode.AlbumMaker) {
          console.warn(`[相册] 汇总跳过：会话无效或已退出 mode=${currentSession?.mode}`);
          return;
        }
        if (currentSession.pendingAlbumMedia && currentSession.pendingAlbumMedia.length > 0) {
          this.flushPendingToGroup(currentSession);
          userSessions.set(userId, currentSession);
          await db.saveUserSession(userId, currentSession);
        }
        if (!(currentSession.albumGroups && currentSession.albumGroups.length > 0)) return;
        userSessions.set(userId, currentSession);
        const deb = this.albumStatusDebounce.get(userId);
        if (deb) {
          clearTimeout(deb);
          this.albumStatusDebounce.delete(userId);
        }
        await this.upsertAlbumCollectStatus(ctx.telegram, chatId, userId, currentSession);
      } catch (err: any) {
        console.error(`[相册模式] ❌ 汇总提示失败:`, err.message);
      }
    }, this.READY_MS);
    this.albumReadyTimeouts.set(userId, readyTimer);
  }

  static async handleMyAlbums(ctx: Context, db: any): Promise<void> {
    const userId = ctx.from?.id;
    if (!userId) return;

    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
    }

    try {
      const albums = await db.getUserAlbums(userId);
      await this.showAlbumList(ctx, db, albums, '🗂️ <b>我的相册列表</b>\n\n');
    } catch (error: any) {
      ErrorLogger.log('AlbumHandler.handleMyAlbums', error, userId);
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery('❌ 列表加载失败').catch(() => {});
      }
    }
  }

  static async handleAllUserAlbums(ctx: Context, db: any): Promise<void> {
    const userId = ctx.from?.id;
    if (userId !== config.superAdminId) return;

    if (ctx.callbackQuery) {
      await ctx.answerCbQuery().catch(() => {});
    }

    try {
      const albums = await db.getAllAlbums();
      await this.showAlbumList(ctx, db, albums, '👥 <b>所有用户相册 (管理员)</b>\n\n');
    } catch (error: any) {
      ErrorLogger.log('AlbumHandler.handleAllUserAlbums', error, userId);
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery('❌ 列表加载失败').catch(() => {});
      }
    }
  }

  private static async showAlbumList(ctx: Context, _db: any, albums: any[], title: string): Promise<void> {
    if (!albums || albums.length === 0) {
      const msg = '📭 暂无相册数据。';
      if (ctx.callbackQuery) {
        await ctx.editMessageText(msg, Markup.inlineKeyboard([[Markup.button.callback('🔙 返回', 'start_album_maker')]]));
      } else {
        await ctx.reply(msg);
      }
      return;
    }

    let text = title;
    const buttons = [];
    const displayAlbums = albums.slice(0, 15);

    for (let i = 0; i < displayAlbums.length; i++) {
      const album = displayAlbums[i];
      if (!album) continue;

      const date = album.createdAt ? new Date(album.createdAt).toLocaleDateString('zh-CN') : '未知日期';
      const rawName = album.name || '未命名相册';
      const safeName = String(rawName).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

      text += `${i + 1}. <b>${safeName}</b> (${date})\n`;
      text += `🔗 链接: <code>${this.getAlbumBaseUrl()}/v/${album.id}</code>\n\n`;

      buttons.push([
        Markup.button.callback(`🗑️ 删除: ${safeName.substring(0, 12)}`, `delete_album_${album.id}`)
      ]);
    }

    text += `💡 提示：点击链接可复制。相册 ${ALBUM_EXPIRE_DAYS} 天后自动清理，且不进入资料备份。`;

    const finalKeyboard = Markup.inlineKeyboard([
      ...buttons,
      [Markup.button.callback('🔙 返回', 'start_album_maker')]
    ]);

    if (ctx.callbackQuery) {
      try {
        await ctx.editMessageText(text, { parse_mode: 'HTML', ...finalKeyboard });
      } catch (err: any) {
        if (!(err.message && err.message.includes('message is not modified'))) {
          throw err;
        }
      }
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...finalKeyboard });
    }
  }

  static async handleDeleteAlbum(ctx: Context, db: any, albumId: string): Promise<void> {
    try {
      const album = await db.getAlbum(albumId);
      if (album) {
        const albumPath = path.join(process.cwd(), 'data/public/albums', albumId);
        if (fs.existsSync(albumPath)) {
          fs.rmSync(albumPath, { recursive: true, force: true });
        }
        await db.deleteAlbum(albumId);

        if (ctx.callbackQuery) {
          await ctx.answerCbQuery('✅ 相册已删除').catch(() => {});
        }

        const userId = ctx.from?.id;
        if (userId) {
          const albums = await db.getUserAlbums(userId);
          await this.showAlbumList(ctx, db, albums, '🗂️ <b>我的相册列表</b>\n\n');
        }
      } else if (ctx.callbackQuery) {
        await ctx.answerCbQuery('❌ 相册不存在').catch(() => {});
      }
    } catch (error) {
      console.error('删除相册失败:', error);
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery('❌ 删除失败').catch(() => {});
      }
    }
  }

  private static processingUsers: Set<number> = new Set();

  private static resolveDownloadUrl(fileLinkHref: string): string {
    let downloadUrl = fileLinkHref;
    const apiRoot = process.env.TELEGRAM_API_ROOT;
    if (apiRoot && apiRoot !== 'https://api.telegram.org') {
      downloadUrl = downloadUrl.replace('https://api.telegram.org', apiRoot);
    }
    return downloadUrl;
  }

  private static sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private static async downloadTelegramFileOnce(
    ctx: Context,
    fileId: string,
    savePath: string
  ): Promise<void> {
    if (fs.existsSync(savePath)) {
      try { fs.unlinkSync(savePath); } catch {}
    }

    const fileLink = await ctx.telegram.getFileLink(fileId);
    const downloadUrl = this.resolveDownloadUrl(fileLink.href);
    const response = await axios({
      method: 'GET',
      url: downloadUrl,
      responseType: 'stream',
      httpsAgent: this.httpsAgent,
      timeout: 600000,
      maxRedirects: 5,
      validateStatus: (s) => s >= 200 && s < 300
    });

    const writer = fs.createWriteStream(savePath);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: any) => {
        if (settled) return;
        settled = true;
        try { response.data.destroy(); } catch {}
        try { writer.destroy(); } catch {}
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const ok = () => {
        if (settled) return;
        settled = true;
        try {
          const size = fs.existsSync(savePath) ? fs.statSync(savePath).size : 0;
          if (size <= 0) {
            fail(new Error('下载文件为空'));
            return;
          }
          resolve();
        } catch (e) {
          fail(e);
        }
      };

      response.data.on('error', fail);
      writer.on('error', fail);
      writer.on('finish', ok);
      response.data.pipe(writer);
    });
  }

  /** 带重试的下载：网络抖动/限流时自动重试（占用全局下载槽） */
  private static async downloadTelegramFile(
    ctx: Context,
    fileId: string,
    savePath: string,
    maxAttempts: number = 3
  ): Promise<void> {
    await this.acquireGlobalDownloadSlot();
    try {
      let lastError: any;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await this.downloadTelegramFileOnce(ctx, fileId, savePath);
          return;
        } catch (err: any) {
          lastError = err;
          if (fs.existsSync(savePath)) {
            try { fs.unlinkSync(savePath); } catch {}
          }
          const msg = err?.message || String(err);
          console.warn(`[相册下载] 第${attempt}/${maxAttempts}次失败: ${msg}`);
          // 文件过大（Bot API 约 20MB 上限）无需重试
          if (/file is too big|FILE_TOO_BIG|too large/i.test(msg)) break;
          if (attempt < maxAttempts) {
            await this.sleep(800 * attempt + Math.floor(Math.random() * 400));
          }
        }
      }
      throw lastError || new Error('下载失败');
    } finally {
      this.releaseGlobalDownloadSlot();
    }
  }

  /** 全局并发池：跨组同时下载 */
  private static async runPool<T>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<void>,
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    if (items.length === 0) return;
    let nextIndex = 0;
    let done = 0;
    const total = items.length;
    const runners = Array.from({ length: Math.min(concurrency, total) }, async () => {
      while (true) {
        const i = nextIndex++;
        if (i >= total) break;
        await worker(items[i], i);
        done++;
        if (onProgress) onProgress(done, total);
      }
    });
    await Promise.all(runners);
  }

  static async handleFinish(ctx: Context, db: any, userSessions?: Map<number, UserSession>): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!userId || !chatId) return;

    if (this.processingUsers.has(userId)) {
      await ctx.reply('⚠️ 您已有相册正在后台生成中，请稍候完成后再试。\n💡 期间可正常使用搜索/发布等其它功能。');
      return;
    }

    // 清理所有分组/汇总定时器，立刻把 pending 并入组
    this.clearAlbumTimers(userId);

    const session = (userSessions && userSessions.get(userId)) || await db.getUserSession(userId);
    if (!session) {
      await ctx.reply('❌ 会话已失效，请重新开始制作相册。');
      return;
    }

    this.flushPendingToGroup(session);

    if (!session.albumGroups || session.albumGroups.length === 0) {
      await ctx.reply('❌ 您还没有添加任何资料，请先发送资料。');
      return;
    }

    // 快照数据后立刻退出相册模式，避免阻塞搜索/发布等其它功能
    let finalGroupsData = JSON.parse(JSON.stringify(session.albumGroups));
    const albumName = session.albumName || `未命名相册_${Date.now().toString().slice(-4)}`;
    const userFirstName = ctx.from?.first_name || '未知';
    const groupCount = finalGroupsData.length;
    const fileCount = this.countAlbumFiles(finalGroupsData);

    if (finalGroupsData.length > MAX_GROUPS) {
      await ctx.reply(`⚠️ 共 ${finalGroupsData.length} 组资料，已超过上限，仅生成前 ${MAX_GROUPS} 组。`);
      finalGroupsData = finalGroupsData.slice(0, MAX_GROUPS);
    }

    if (userSessions) userSessions.delete(userId);
    await db.clearUserSession(userId);
    this.albumStatusMsgId.delete(userId);

    this.processingUsers.add(userId);
    // 一点生成就先报组数/文件数，不再依赖停手汇总
    const statusMsg = await ctx.reply(
      `🚀 <b>相册已转入后台生成</b>\n` +
      `📦 已确认 <b>${groupCount}</b> 组 / <b>${fileCount}</b> 个文件\n` +
      `📊 准备下载中...\n` +
      `💡 期间可正常使用搜索、发布、上传等。`,
      { parse_mode: 'HTML' }
    );

    const telegram = ctx.telegram;

    // 后台执行：不阻塞 Telegraf 主循环
    setImmediate(() => {
      this.runAlbumGenerationInBackground({
        telegram,
        db,
        userId,
        chatId,
        statusMessageId: statusMsg.message_id,
        albumName,
        userFirstName,
        finalGroupsData
      }).catch(async (error: any) => {
        ErrorLogger.log('AlbumHandler.backgroundGenerate', error, userId);
        try {
          await telegram.sendMessage(chatId, `❌ 生成相册失败，请重试: ${error?.message || error}`);
        } catch {}
      }).finally(() => {
        this.processingUsers.delete(userId);
      });
    });
  }

  private static async runAlbumGenerationInBackground(opts: {
    telegram: Context['telegram'];
    db: any;
    userId: number;
    chatId: number;
    statusMessageId: number;
    albumName: string;
    userFirstName: string;
    finalGroupsData: any[];
  }): Promise<void> {
    const { telegram, db, userId, chatId, statusMessageId, albumName, userFirstName } = opts;
    let finalGroupsData = opts.finalGroupsData;

    const albumId = `album_${uuidv4().slice(0, 8)}`;
    const albumBaseDir = path.join(process.cwd(), 'data/public/albums', albumId);

    type DlTask = {
      groupIndex: number;
      fileIdx: number;
      file: any;
      savePath: string;
      relativeId: string;
      type: 'photo' | 'video';
    };

    const groupResults: Array<Array<{ id: string; type: string; order: number } | null>> = [];
    const allTasks: DlTask[] = [];

    for (let i = 0; i < finalGroupsData.length; i++) {
      const group = finalGroupsData[i];
      const videoDir = path.join(albumBaseDir, `group_${i + 1}`, 'videos');
      const photoDir = path.join(albumBaseDir, `group_${i + 1}`, 'photos');
      if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });
      if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true });

      groupResults[i] = new Array(group.files.length).fill(null);

      for (let fileIdx = 0; fileIdx < group.files.length; fileIdx++) {
        const file = group.files[fileIdx];
        const uniqueId = `${i}_${fileIdx}_${String(file.id).substring(String(file.id).length - 8)}`;
        if (file.type === 'video') {
          const fileName = `video_${uniqueId}.mp4`;
          allTasks.push({
            groupIndex: i,
            fileIdx,
            file,
            savePath: path.join(videoDir, fileName),
            relativeId: `group_${i + 1}/videos/${fileName}`,
            type: 'video'
          });
        } else {
          const fileName = `photo_${uniqueId}.jpg`;
          allTasks.push({
            groupIndex: i,
            fileIdx,
            file,
            savePath: path.join(photoDir, fileName),
            relativeId: `group_${i + 1}/photos/${fileName}`,
            type: 'photo'
          });
        }
      }
    }

    // 单人任务并发（默认提高到 12）；多人时还有全局上限保护
    const GLOBAL_CONCURRENCY = Math.max(1, parseInt(process.env.ALBUM_DOWNLOAD_CONCURRENCY || '12', 10) || 12);
    let lastProgressEdit = 0;
    const totalPlanned = allTasks.length;

    // 伪造一个轻量 ctx 供下载复用 getFileLink
    const fakeCtx = { telegram } as Context;

    const tryDownloadTask = async (task: DlTask, attempts: number) => {
      await this.downloadTelegramFile(fakeCtx, task.file.id, task.savePath, attempts);
      // 结果写入本任务私有数组，不会串到其他人
      groupResults[task.groupIndex][task.fileIdx] = {
        id: task.relativeId,
        type: task.type,
        order: task.fileIdx
      };
    };

    const updateProgress = (phase: string, done: number, total: number) => {
      const now = Date.now();
      if (done === total || done % 5 === 0 || now - lastProgressEdit > 2000) {
        lastProgressEdit = now;
        telegram.editMessageText(
          chatId,
          statusMessageId,
          undefined,
          `🚀 ${phase}\n` +
          `📦 ${finalGroupsData.length} 组 / ${totalPlanned} 个文件\n` +
          `📊 进度：${done}/${total}\n` +
          `⚡ 单人并发：${GLOBAL_CONCURRENCY} / 全局上限：${this.getGlobalDownloadLimit()}\n` +
          `💡 其它功能可正常使用`
        ).catch(() => {});
      }
    };

    console.log(`[相册后台] 用户 ${userId} 开始生成 ${albumId}，组数=${finalGroupsData.length}，文件=${totalPlanned}`);

    await this.runPool(allTasks, GLOBAL_CONCURRENCY, async (task) => {
      try {
        await tryDownloadTask(task, 3);
      } catch (err: any) {
        console.error(`❌ 首轮失败 (组${task.groupIndex + 1}, 文件${task.fileIdx + 1}):`, err.message);
      }
    }, (done, total) => updateProgress('后台下载中...', done, total));

    const failedTasks = allTasks.filter(t => !groupResults[t.groupIndex][t.fileIdx]);
    if (failedTasks.length > 0) {
      await telegram.editMessageText(
        chatId,
        statusMessageId,
        undefined,
        `♻️ 正在补下失败文件：0/${failedTasks.length}`
      ).catch(() => {});

      await this.runPool(failedTasks, Math.min(3, GLOBAL_CONCURRENCY), async (task) => {
        try {
          await tryDownloadTask(task, 4);
        } catch (err: any) {
          console.error(`❌ 补下仍失败 (组${task.groupIndex + 1}, 文件${task.fileIdx + 1}):`, err.message);
        }
      }, (done, total) => updateProgress('后台补下中...', done, total));
    }

    const finalGroups = [];
    let successCount = 0;
    for (let i = 0; i < finalGroupsData.length; i++) {
      const processedFiles = (groupResults[i] || []).filter(
        (f): f is { id: string; type: string; order: number } => !!f
      );
      successCount += processedFiles.length;
      if (processedFiles.length === 0) {
        console.warn(`⚠️ 第 ${i + 1} 组全部下载失败，已跳过`);
        continue;
      }
      finalGroups.push({
        id: `group_${i + 1}`,
        caption: finalGroupsData[i].caption,
        files: processedFiles.map(({ id, type }) => ({ id, type }))
      });
    }

    const failCount = totalPlanned - successCount;
    if (finalGroups.length === 0) {
      throw new Error('所有资料下载失败，请稍后重试（可能含超过20MB的视频，Bot无法下载）');
    }

    const albumData = { id: albumId, userId, name: albumName, groups: finalGroups, createdAt: new Date().toISOString() };
    const validation = AlbumDataValidator.validate(albumData);
    if (!validation.valid) throw new Error(validation.errors.join('；') || '数据不完整');

    await db.saveAlbum(albumId, albumData);

    const url = `${this.getAlbumBaseUrl()}/v/${albumId}`;
    const adminId = config.superAdminId;
    const totalFiles = successCount;

    if (userId !== adminId) {
      const adminMsg = `🔔 <b>新相册生成提醒</b>\n\n` +
                       `👤 用户: ${userFirstName} (ID: <code>${userId}</code>)\n` +
                       `🏷️ 名称: <b>${albumName}</b>\n` +
                       `📂 组数: ${finalGroups.length} / 资料: ${totalFiles}` +
                       (failCount > 0 ? `（失败 ${failCount}）` : '') + `\n` +
                       `⏳ ${ALBUM_EXPIRE_DAYS} 天后自动清除\n\n` +
                       `🔗 链接: <code>${url}</code>`;
      try {
        await telegram.sendMessage(adminId, adminMsg, { parse_mode: 'HTML' });
      } catch (e) {
        console.error('通知管理员失败:', e);
      }
    }

    const qrBuffer = await qrcode.toBuffer(url);
    await telegram.deleteMessage(chatId, statusMessageId).catch(() => {});

    let caption = `✅ <b>相册制作成功！</b>\n\n` +
               `🏷️ 名称：<b>${albumName}</b>\n` +
               `📂 组数：${finalGroups.length}　资料：${totalFiles}/${totalPlanned}\n`;
    if (failCount > 0) {
      caption += `⚠️ 有 <b>${failCount}</b> 个文件下载失败（常见原因：视频超过20MB）\n`;
    }
    caption += `⏳ 将在 <b>${ALBUM_EXPIRE_DAYS} 天</b>后自动清除（不进入备份）\n\n` +
               `🔗 专属链接 (点击复制)：\n<code>${url}</code>`;

    await telegram.sendPhoto(chatId, { source: qrBuffer }, {
      caption,
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('🏠 返回主菜单', 'back_to_main')]])
    });
  }

  static async handleCancel(ctx: Context, db: any): Promise<void> {
    const userId = ctx.from?.id;
    if (!userId) return;
    const pendingTimer = this.albumTimeouts.get(userId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.albumTimeouts.delete(userId);
    }
    await db.clearUserSession(userId);
    await ctx.reply('❌ 已退出相册制作模式。');
  }
}
