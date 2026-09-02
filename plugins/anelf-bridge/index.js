/**
 * Anelf Bridge — SillyTavern 官方 server plugin。
 *
 * 暴露 /api/plugins/anelf-bridge/* 端点，让外部程序（AnelfAgent）以独立
 * 对话参与者的身份直接与酒馆角色交流，复用酒馆内部的角色卡、聊天文件
 * 与已配置的生成管道（main_api + chat_completion_source + secrets）。
 *
 * 不修改酒馆核心源码；通过 config.yaml 的 enableServerPlugins 启用，
 * 由 AnelfAgent 实体在启动酒馆时自动注入并开启。
 */

import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { fileURLToPath } from 'node:url';

import express from 'express';

// 通过绝对路径引用酒馆内部模块（插件目录在 <st>/plugins/anelf-bridge/）
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..', '..', 'src');

async function imp(rel) {
    return import(url.pathToFileURL(path.join(SRC, rel)).href);
}

export const info = {
    id: 'anelf-bridge',
    name: 'Anelf Bridge',
    description: '让 AnelfAgent 的 AI 以独立身份与酒馆角色对话的桥接端点',
};

/** 酒馆聊天 JSONL 元信息首行的判定键 */
const META_KEYS = ['user_name', 'character_name', 'create_date', 'chat_metadata'];

function isMetaRow(row) {
    return row && typeof row === 'object' && !('mes' in row) &&
        META_KEYS.some((k) => k in row);
}

function nowString() {
    // 与酒馆前端一致的日期格式（粗略即可，仅作展示）
    return new Date().toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase();
}

/** 组装角色对话 prompt（system=角色卡字段，历史 user/assistant 交替） */
function buildMessages(char, chat, userName, newMessage) {
    const parts = [];
    const desc = (char.description || '').trim();
    const personality = (char.personality || '').trim();
    const scenario = (char.scenario || '').trim();
    const sysPrompt = (char.system_prompt || '').trim();

    if (sysPrompt) parts.push(sysPrompt);
    parts.push(`Write ${char.name}'s next reply in a roleplay chat with ${userName}.`);
    if (desc) parts.push(`[${char.name}'s Description]\n${desc}`);
    if (personality) parts.push(`[${char.name}'s Personality]\n${personality}`);
    if (scenario) parts.push(`[Scenario]\n${scenario}`);
    parts.push(`Stay in character as ${char.name}. Do not speak for ${userName}.`);

    const messages = [{ role: 'system', content: parts.join('\n\n') }];
    for (const row of chat) {
        if (isMetaRow(row) || row.is_system) continue;
        const mes = String(row.mes || '').trim();
        if (!mes) continue;
        // is_user=true 表示外部参与者（AI/用户）说的话；false 是角色回复
        messages.push({ role: row.is_user ? 'user' : 'assistant', content: mes });
    }
    messages.push({ role: 'user', content: newMessage });
    return messages;
}

/**
 * 通过本机 HTTP 自调用 generate 端点（带 session cookie + CSRF token）。
 * 比伪造 Express req/res 更稳：完整走酒馆的中间件与 generate 处理器，
 * 不依赖其内部 handler 结构，对酒馆版本变化更健壮。
 */
async function callGenerate(port, payload) {
    const base = `http://127.0.0.1:${port}`;
    // 1) 领取 CSRF token（同时拿 session cookie）
    const tokenResp = await fetch(`${base}/csrf-token`);
    const setCookie = tokenResp.headers.get('set-cookie') || '';
    const { token } = await tokenResp.json();
    const cookie = setCookie.split(';')[0];

    // 2) 调 generate（stream:false 拿完整 JSON）
    const genResp = await fetch(`${base}/api/backends/chat-completions/generate`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': token,
            'Cookie': cookie,
        },
        body: JSON.stringify({ ...payload, stream: false }),
    });
    const text = await genResp.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: genResp.status, body };
}

export async function init(router) {
    const { getAllUserHandles, getUserDirectories } = await imp('users.js');
    const { read: readCharacterCard } = await imp('character-card-parser.js');
    const { getConfigValue } = await imp('util.js');
    // 本机 HTTP 自调用 generate 用的端口
    const stPort = getConfigValue('port', 8000, 'number');

    // 插件机制要求：直接把路由挂到传入的 router（已挂载在 /api/plugins/<id> 下），
    // 不再包一层 express.Router()。
    router.use(express.json({ limit: '5mb' }));

    // 默认用户（无账户系统时的 default-user）
    async function defaultUser() {
        const handles = await getAllUserHandles();
        const handle = handles[0];
        const directories = getUserDirectories(handle);
        return { handle, directories };
    }

    /** 加载角色卡 PNG 内嵌 JSON（V2 卡取 data 字段展开）。read 需要 Buffer。 */
    function loadCharacter(directories, avatar) {
        const file = path.join(directories.characters, avatar);
        if (!fs.existsSync(file)) return null;
        let parsed;
        try {
            parsed = JSON.parse(readCharacterCard(fs.readFileSync(file)));
        } catch {
            return null;
        }
        if (!parsed) return null;
        return parsed.data && typeof parsed.data === 'object'
            ? { ...parsed, ...parsed.data }
            : parsed;
    }

    /** 聊天文件路径（不含扩展名） */
    function chatPath(directories, avatar, fileName) {
        const charName = avatar.replace(/\.png$/i, '');
        return path.join(directories.chats, charName, `${fileName}.jsonl`);
    }

    function readChat(directories, avatar, fileName) {
        const p = chatPath(directories, avatar, fileName);
        if (!fs.existsSync(p)) return [];
        return fs.readFileSync(p, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => { try { return JSON.parse(l); } catch { return null; } })
            .filter(Boolean);
    }

    function writeChat(directories, avatar, fileName, chat) {
        const p = chatPath(directories, avatar, fileName);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, chat.map((r) => JSON.stringify(r)).join('\n'), 'utf8');
    }

    /**
     * POST /say — AI 对角色说一句话并生成角色回复。
     * body: { avatar, message, name?, chat_file? }
     *   avatar     角色标识（如 "Seraphina.png"）
     *   message    AI 说的话
     *   name       显示名（默认 "Anelf"）
     *   chat_file  聊天文件名（不含 .jsonl，默认按日期）
     */
    router.post('/say', async (req, res) => {
        try {
            const { avatar, message, name = 'Anelf' } = req.body || {};
            let { chat_file } = req.body || {};
            if (!avatar || !message || !String(message).trim()) {
                return res.status(400).json({ error: 'avatar 和 message 必填' });
            }
            const { handle, directories } = await defaultUser();
            const char = loadCharacter(directories, avatar);
            if (!char) {
                return res.status(404).json({ error: `角色不存在: ${avatar}` });
            }
            if (!chat_file) {
                chat_file = `Anelf - ${new Date().toISOString().slice(0, 10)}`;
            }

            const chat = readChat(directories, avatar, chat_file);
            if (chat.length === 0) {
                chat.push({
                    user_name: name,
                    character_name: char.name,
                    create_date: nowString(),
                    chat_metadata: { source: 'anelf-bridge' },
                });
            }

            // 组装 prompt 并调用酒馆内部 generate
            const messages = buildMessages(char, chat, name, String(message).trim());
            const settingsRaw = fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8');
            const settings = JSON.parse(settingsRaw);
            const oai = settings.oai_settings || {};

            const genBody = {
                chat_completion_source: oai.chat_completion_source || 'openai',
                custom_url: oai.custom_url || undefined,
                model: oai.openai_model || settings.model || undefined,
                messages,
                temperature: oai.temp_openai ?? 1.0,
                max_tokens: oai.openai_max_tokens ?? 400,
                stream: false,
            };
            const gen = await callGenerate(stPort, genBody);
            const body = gen.body;
            if (gen.status >= 400 || !body) {
                return res.status(502).json({ error: 'generate 失败', status: gen.status, body });
            }
            const reply = (
                body.choices?.[0]?.message?.content ??
                body.content?.[0]?.text ??
                body.text ?? ''
            ).trim();
            if (!reply) {
                return res.status(502).json({ error: '模型返回空回复', body });
            }

            const ts = nowString();
            chat.push({ name, is_user: true, is_system: false, send_date: ts, mes: String(message).trim() });
            chat.push({ name: char.name, is_user: false, is_system: false, send_date: nowString(), mes: reply });
            writeChat(directories, avatar, chat_file, chat);

            return res.json({
                ok: true,
                chat_file,
                character: char.name,
                reply,
                message_count: chat.filter((r) => !isMetaRow(r)).length,
            });
        } catch (error) {
            console.error('[anelf-bridge] /say 失败:', error);
            return res.status(500).json({ error: String(error?.message || error) });
        }
    });

    /** GET /health — 探测插件与生成配置是否就绪 */
    router.get('/health', async (_req, res) => {
        try {
            const { directories } = await defaultUser();
            const settings = JSON.parse(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8'));
            const oai = settings.oai_settings || {};
            res.json({
                ok: true,
                plugin: info.id,
                source: oai.chat_completion_source || null,
                model: oai.openai_model || settings.model || null,
                custom_url: oai.custom_url || null,
            });
        } catch (error) {
            res.status(500).json({ error: String(error?.message || error) });
        }
    });

    // 插件机制负责把本 router 挂到 /api/plugins/anelf-bridge（见 plugin-loader）
    console.log('[anelf-bridge] 桥接端点已就绪');
}

export async function exit() {
    // 无持久资源
}
