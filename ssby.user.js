// ==UserScript==
// @name         桃趣乐友叔叔不约小助手
// @namespace    https://www.shushubuyue.net/
// @version      2.14
// @description  桃趣乐友叔叔不约小助手，关注“桃趣乐友”公众号享受最新版本。
// @author       桃趣乐友
// @match        *://shushubuyue.net/*
// @match        *://*.shushubuyue.net/*
// @match        *://shushubuyue.com/*
// @match        *://*.shushubuyue.com/*
// @match        *://pingzishuo.com/*
// @match        *://*.pingzishuo.com/*
// @include      *://shushubuyue.net/*
// @include      *://*.shushubuyue.net/*
// @include      *://shushubuyue.com/*
// @include      *://*.shushubuyue.com/*
// @include      *://pingzishuo.com/*
// @include      *://*.pingzishuo.com/*
// @grant        none
// @run-at       document-start
// @inject-into  page
// @license      Apache License 2.0
// ==/UserScript==

(function() {
    'use strict';

    // ============ 日志开关 ============
    // 开发调试时改成 true 输出全部日志；日常使用保持 false
    // 仅静默本脚本日志（统一以 [SSBY] 开头），不影响站点与其它脚本的输出
    const DEBUG = false;
    if (!DEBUG) {
        try {
            const nativeLog = console.log;
            // 只静默本脚本的日志（统一以 [SSBY] 开头），站点与其它脚本的输出原样透传
            console.log = function () {
                const first = arguments.length > 0 ? arguments[0] : '';
                if (typeof first === 'string' && first.indexOf('[SSBY]') === 0) return;
                nativeLog.apply(console, arguments);
            };
        } catch (e) { /* 某些环境 console 不可写，忽略，仅影响日志静默 */ }
    }

    // SocketBridge：通过 WebSocket 接口层加速切换与读取对方信息，接口不可用时回退 DOM 逻辑。
    const SocketBridge = (function () {
        'use strict';

        // 常量
        const ENGINE_MESSAGE = '4';        // Engine.IO message 帧前缀
        const FRAME_EVENT = '2';           // Socket.IO EVENT
        const FRAME_ACK = '3';             // Socket.IO ACK
        const MIN_REMATCH_DELAY_MS = 500;  // 结束确认后、重发 new 前的最小间隔
        const END_ACK_TIMEOUT_MS = 3000;   // 结束回执超时，超时回退 DOM
        const PARTNER_CACHE_TTL_MS = 8000;    // 搭档资料有效期，防跨会话串场
        // 不算"对方反馈"的事件：心跳类，以及自己消息的回声（clientMessage）
        const ACTIVITY_IGNORE_EVENTS = ['heartbeat', 'heartBeat', 'ping', 'pong',
            'sysHeartbeat', 'heartbeatAck', 'keepAlive', 'clientMessage'];

        function isIgnoredActivityEvent(event) {
            return ACTIVITY_IGNORE_EVENTS.indexOf(String(event)) >= 0;
        }

        const deps = {
            isOn: function () { return false; }, // 主循环是否开启
            fallbackLeave: null,                 // 纯 DOM 离开函数
            onRawFrame: null,                    // 非 syscmd 事件帧 / 二进制帧交给外部处理
            onPartnerMessage: null,              // 收到对方消息（strangerMessage 事件）时通知外部
            onPartnerActivity: null,             // 收到对方任意反馈（除心跳）时通知外部
            onPartnerConnected: null             // 新会话建立（connected）时通知外部，用于统计
        };

        let bridgeInstalled = false; // 是否已成功钩住 WebSocket
        let bridgeVerified = false;  // 是否解析到过业务帧
        let socketOpen = false;
        let socketCurrent = null;
        let socketPacketId = 0;      // 自建 ackId 自增计数
        let socketNewPayload = null; // 捕获的 new 载荷
        let partnerCache = null;     // { chatId, gender, userId, ts }
        let partnerUserId = '';      // 当前对方用户ID（从 connected 帧提取，跨会话稳定）
        let socketFlowOwned = false;
        let socketMatchInProgress = false;
        let socketEndPending = false;
        let socketEndPacketId = null;
        let socketHandledChatId = null;
        let endTimeoutTimer = null;
        let partnerSession = null;   // 当前会话 { chatId, userId, at }，at 为本会话准确的开始时间

        function socketDisabled() {
            try { return localStorage.getItem('ssby_socket_disabled') === 'true'; }
            catch (e) { return false; }
        }

        function parseSocketIoPacket(data) {
            if (typeof data !== 'string') return null;
            let packet = data;
            if (packet.charAt(0) === ENGINE_MESSAGE) packet = packet.slice(1);
            const type = packet.charAt(0);
            if (type !== FRAME_EVENT && type !== FRAME_ACK) return null;
            packet = packet.slice(1);
            const idx = packet.indexOf('[');
            if (idx < 0) return null;
            const idText = packet.slice(0, idx);
            try {
                const payload = JSON.parse(packet.slice(idx));
                if (!Array.isArray(payload)) return null;
                if (type === FRAME_EVENT && typeof payload[0] !== 'string') return null;
                return {
                    type: type === FRAME_EVENT ? 'event' : 'ack',
                    event: payload[0],
                    args: payload.slice(1),
                    packetId: /^\d+$/.test(idText) ? Number(idText) : null
                };
            } catch (e) {
                return null;
            }
        }

        function isOpen() { return socketOpen && !!socketCurrent; }

        function sendEvent(event, payload, requestAck) {
            if (!isOpen()) return false;
            const id = requestAck ? ++socketPacketId : null;
            const frame = ENGINE_MESSAGE + FRAME_EVENT +
                (id === null ? '' : String(id)) +
                JSON.stringify([event, payload]);
            try { socketCurrent.send(frame); return true; }
            catch (e) { return false; }
        }

        function sendEnd(chatId) {
            if (!chatId || !isOpen()) return false;
            const id = ++socketPacketId;
            const frame = ENGINE_MESSAGE + FRAME_EVENT + String(id) +
                JSON.stringify(['syscmd', { msg: 'end', chatId: chatId, countTalked: true }]);
            try { socketCurrent.send(frame); socketEndPacketId = id; return true; }
            catch (e) { return false; }
        }

        // 对方用户ID的候选字段名（connected 帧实测为顶层 partnerIdEncrypted，放首位）
        const PARTNER_ID_KEYS = ['partnerIdEncrypted', 'userId', 'strUserId', 'uid', 'strUid',
            'userNo', 'strUserNo', 'strNumber', 'strAccount', 'accountId', 'strAccountId',
            'partnerUserId', 'strPartnerUserId', 'targetUserId'];
        // 顶层字段用更严格的候选，避免误取通用 id
        const PARTNER_ID_KEYS_TOP = ['partnerIdEncrypted', 'userId', 'strUserId', 'partnerUserId',
            'targetUserId', 'strPartnerUserId', 'uid', 'strUid', 'userNo', 'strUserNo'];

        function pickPartnerId(source, keys) {
            if (!source || typeof source !== 'object') return '';
            for (let i = 0; i < keys.length; i++) {
                const v = source[keys[i]];
                if (v != null && String(v).trim()) return String(v).trim();
            }
            return '';
        }

        function parsePartner(command) {
            const info = command && typeof command === 'object' ? command : {};
            const pInfo = info.partnerInfoObj && typeof info.partnerInfoObj === 'object'
                ? info.partnerInfoObj : {};
            const gRaw = pInfo.strGender != null ? pInfo.strGender : info.strGender;
            const chatId = typeof info.chatId === 'string' ? info.chatId : '';
            const userId = pickPartnerId(pInfo, PARTNER_ID_KEYS) || pickPartnerId(info, PARTNER_ID_KEYS_TOP);
            const g = String(gRaw == null ? '' : gRaw).trim().toLowerCase();
            let gender = '';
            if (g === 'm' || g.indexOf('男') >= 0) gender = '男';
            else if (g === 'f' || g.indexOf('女') >= 0) gender = '女';
            if (!gender || !chatId) return null;
            return { gender: gender, chatId: chatId, userId: userId };
        }

        function onEndAck() {
            if (!socketEndPending) return;
            socketEndPending = false;
            socketEndPacketId = null;
            if (endTimeoutTimer) { clearTimeout(endTimeoutTimer); endTimeoutTimer = null; }
            if (!socketNewPayload) {
                console.log('[SSBY] 接口结束已确认，但未捕获 new 载荷，回退 DOM');
                if (deps.fallbackLeave) deps.fallbackLeave();
                return;
            }
            setTimeout(function () {
                if (!isActive()) {
                    console.log('[SSBY] 重发 new 前接口已失效，回退 DOM');
                    if (deps.fallbackLeave) deps.fallbackLeave();
                    return;
                }
                const payload = socketNewPayload;
                socketMatchInProgress = true;
                socketHandledChatId = null;
                partnerCache = null;
                partnerUserId = '';
                partnerSession = null;
                if (!sendEvent('syscmd', payload, false)) {
                    console.log('[SSBY] 重发 new 失败，回退 DOM');
                    if (deps.fallbackLeave) deps.fallbackLeave();
                } else {
                    console.log('[SSBY] 接口已发起重新匹配');
                }
            }, MIN_REMATCH_DELAY_MS);
        }

        function onMessage(data) {
            if (typeof data !== 'string') {
                if (deps.onRawFrame) deps.onRawFrame(null, data, 'in');
                return;
            }
            const pkt = parseSocketIoPacket(data);
            if (!pkt) return;
            if (pkt.type === 'ack') {
                if (pkt.packetId === socketEndPacketId) onEndAck();
                return;
            }
            if (pkt.event !== 'syscmd') {
                // 协议已确认：strangerMessage = 对方发来的消息，用于统计对方说了几句
                if (pkt.event === 'strangerMessage' && deps.onPartnerMessage) {
                    deps.onPartnerMessage(pkt.args && pkt.args[0]);
                }
                // 除心跳和自己消息回声外，任何收到的业务事件都算"对方有反馈"
                if (deps.onPartnerActivity && !isIgnoredActivityEvent(pkt.event)) {
                    deps.onPartnerActivity(pkt.event);
                }
                if (deps.onRawFrame) deps.onRawFrame(pkt, null, 'in');
                return;
            }
            const cmd = pkt.args[0];
            const msg = typeof cmd === 'string' ? cmd : (cmd && cmd.msg);
            if (!msg) return;
            if (!bridgeVerified) {
                bridgeVerified = true;
                console.log('[SSBY] Socket Bridge 已识别业务帧，接口加速启用');
            }
            if (msg === 'connected') {
                socketMatchInProgress = false;
                const partner = parsePartner(cmd);
                // 提取对方用户ID：chatId 是随机会话号，只有 partnerIdEncrypted 稳定
                const cmdInfo = cmd && typeof cmd === 'object' ? cmd : {};
                const cmdPInfo = cmdInfo.partnerInfoObj && typeof cmdInfo.partnerInfoObj === 'object'
                    ? cmdInfo.partnerInfoObj : {};
                partnerUserId = pickPartnerId(cmdPInfo, PARTNER_ID_KEYS)
                    || pickPartnerId(cmdInfo, PARTNER_ID_KEYS_TOP);
                const pInfoKeys = (cmd && cmd.partnerInfoObj && typeof cmd.partnerInfoObj === 'object')
                    ? Object.keys(cmd.partnerInfoObj) : [];
                console.log('[SSBY] connected 解析: 对方资料字段=[' + pInfoKeys.join(',') +
                    '] 顶层字段=[' + Object.keys(cmd || {}).join(',') + '] 提取ID=' + (partnerUserId || '(空)'));
                try {
                    // 需要核对完整字段时：localStorage.setItem('ssby_dump_connected','true') 后刷新网页
                    if (localStorage.getItem('ssby_dump_connected') === 'true') {
                        let dump = '';
                        try { dump = JSON.stringify(cmd); } catch (e) { dump = '[无法序列化]'; }
                        console.log('[SSBY][connected 原始帧]', dump);
                    }
                } catch (e) {}
                // 记录本会话准确的开始时间（以会话ID标识，供呼吸灯计时校准）
                const sessionChatId = partner ? partner.chatId
                    : (typeof cmd.chatId === 'string' ? cmd.chatId : '');
                partnerSession = { chatId: sessionChatId, userId: partnerUserId, at: Date.now() };
                if (partner) {
                    partnerCache = { chatId: partner.chatId, gender: partner.gender, userId: partner.userId, ts: Date.now() };
                    socketHandledChatId = partner.chatId;
                }
                if (deps.onPartnerConnected) {
                    deps.onPartnerConnected({
                        chatId: partnerSession.chatId,
                        userId: partnerSession.userId,
                        gender: partner ? partner.gender : null,
                        at: partnerSession.at
                    });
                }
            } else if (msg === 'end' || msg === 'endByPartner') {
                // 服务端以 event 帧形式回执结束（部分实现无独立 ack）
                if (socketEndPending) onEndAck();
            }
        }

        function install() {
            if (bridgeInstalled) return;
            const proto = window.WebSocket && window.WebSocket.prototype;
            if (!proto) { bridgeInstalled = true; return; }
            if (proto.__ssbyBridgeInstalled) { bridgeInstalled = true; return; }
            const nativeSend = proto.send;
            const nativeAdd = proto.addEventListener;
            const tracked = new WeakSet();

            function track(sock) {
                if (tracked.has(sock)) return;
                tracked.add(sock);
                socketCurrent = sock;
                socketOpen = true;
                nativeAdd.call(sock, 'open', function () {
                    if (socketCurrent === sock) socketOpen = true;
                });
                nativeAdd.call(sock, 'message', function (e) { onMessage(e.data); });
                nativeAdd.call(sock, 'close', function () {
                    if (socketCurrent !== sock) return;
                    socketOpen = false;
                    socketFlowOwned = false;
                    socketMatchInProgress = false;
                    // 断线后会话信息不可信，清掉，避免旧会话的时间/身份被误用
                    partnerSession = null;
                    partnerUserId = '';
                    if (socketEndPending) {
                        socketEndPending = false;
                        socketEndPacketId = null;
                        console.log('[SSBY] Socket 断开且等待结束确认，回退 DOM');
                        if (deps.fallbackLeave) deps.fallbackLeave();
                    } else {
                        console.log('[SSBY] Socket 连接已断开，回退 DOM 检测');
                    }
                });
            }

            proto.send = function (data) {
                track(this);
                if (typeof data !== 'string') {
                    if (deps.onRawFrame) deps.onRawFrame(null, data, 'out');
                    return nativeSend.call(this, data);
                }
                const pkt = parseSocketIoPacket(data);
                if (pkt && pkt.packetId != null) {
                    socketPacketId = Math.max(socketPacketId, pkt.packetId);
                }
                if (pkt && pkt.type === 'event' && pkt.event === 'syscmd') {
                    const cmd = pkt.args[0];
                    const m = typeof cmd === 'string' ? cmd : (cmd && cmd.msg);
                    if (m === 'new') {
                        socketNewPayload = JSON.parse(JSON.stringify(cmd));
                        socketMatchInProgress = true;
                        socketFlowOwned = true;
                        socketEndPending = false;
                        socketHandledChatId = null;
                        partnerCache = null;
                        partnerUserId = '';
                        partnerSession = null;
                        console.log('[SSBY] 已捕获 new 载荷，准备接口加速');
                    }
                } else if (pkt) {
                    if (deps.onRawFrame) deps.onRawFrame(pkt, null, 'out');
                }
                return nativeSend.call(this, data);
            };
            try {
                Object.defineProperty(proto, '__ssbyBridgeInstalled', {
                    configurable: false, enumerable: false, value: true, writable: false
                });
            } catch (e) { /* 某些引擎 defineProperty 受限，忽略 */ }
            bridgeInstalled = true;
        }

        function isActive() {
            return bridgeInstalled && bridgeVerified && !socketDisabled() && deps.isOn();
        }

        function takePartner() {
            if (!isActive()) return null;
            if (!partnerCache) return null;
            if (Date.now() - partnerCache.ts > PARTNER_CACHE_TTL_MS) {
                partnerCache = null;
                return null;
            }
            return partnerCache;
        }

        function consumePartner() {
            partnerCache = null;
            partnerUserId = '';
            partnerSession = null; // 会话结束，旧会话开始时间随之失效
            socketHandledChatId = null;
        }

        function endAndRematch() {
            if (!isActive()) return false;
            if (!isOpen()) return false;
            const chatId = socketHandledChatId || (partnerCache && partnerCache.chatId);
            if (!chatId) return false;
            if (!sendEnd(chatId)) return false;
            socketFlowOwned = true;
            socketEndPending = true;
            consumePartner();
            if (endTimeoutTimer) clearTimeout(endTimeoutTimer);
            endTimeoutTimer = setTimeout(function () {
                endTimeoutTimer = null;
                if (!socketEndPending) return;
                socketEndPending = false;
                socketEndPacketId = null;
                console.log('[SSBY] 接口结束未收到确认，回退 DOM 离开');
                if (deps.fallbackLeave) deps.fallbackLeave();
            }, END_ACK_TIMEOUT_MS);
            return true;
        }

        function reset() {
            socketFlowOwned = false;
            socketMatchInProgress = false;
            socketEndPending = false;
            socketEndPacketId = null;
            socketHandledChatId = null;
            partnerCache = null;
            partnerUserId = '';
            partnerSession = null;
            if (endTimeoutTimer) { clearTimeout(endTimeoutTimer); endTimeoutTimer = null; }
        }

        function bind(d) {
            if (d) Object.assign(deps, d);
        }

        return {
            install: install,
            isActive: isActive,
            takePartner: takePartner,
            endAndRematch: endAndRematch,
            consumePartner: consumePartner,
            reset: reset,
            bind: bind,
            // 读取当前对方用户ID（从 connected 帧提取，不消费、不受主循环开关影响）
            getPartnerUserId: function () { return partnerUserId; },
            // 读取当前会话开始信息 { chatId, userId, at }；会话结束后清空
            getSessionStart: function () { return partnerSession; }
        };
    })();
    SocketBridge.install();
    console.log('[SSBY] 接口桥已安装，等待业务帧以启用加速');

    // ============ 图片抢存 ============
    // WS 帧到达瞬间抓图，把聊天框里临时签名地址换成本地 Blob URL
    const ImageVault = (function () {
        'use strict';

        const MAX_ITEMS = 30;       // 最多缓存的张数，超出按最旧的淘汰
        const APPLY_WINDOW = 10000; // 新存的图在 10 秒内持续尝试替换 DOM

        // 提取用（带 g，仅用于 match）
        const URL_G = /https?:\/\/[^\s"'\\<>,;)\]]+/gi;
        // 判定用（不带 g，避免 lastIndex 串味）
        const IMG_EXT = /\.(?:jpe?g|png|gif|webp|bmp|avif)(?:\?|#|$)/i;

        const store = new Map();   // 原图 URL -> { blob, objectUrl, ts }
        const inflight = new Set(); // 已发起、尚未落库的 URL
        let enabled = true;
        try { enabled = localStorage.getItem('ssby_img_vault') !== 'false'; } catch (e) {}

        // 抓包模式：true 时记录每一帧，默认只记每种事件的第一帧
        let probe = false;
        try { probe = localStorage.getItem('ssby_probe') === 'true'; } catch (e) {}

        const eventHits = new Map(); // 协议探针：事件名 -> 已记录次数
        const logBuf = [];           // 日志缓冲，供 __ssbyImgLog() 一次性导出
        let observer = null;
        let scheduled = false;
        let lastStaleScan = 0;       // 陈旧图（存库超 10 秒）上次全量扫描时间，用于低频兜底

        // 日志脱敏：URL 只保留主机，路径打码，避免日志暴露图片地址
        function maskUrl(s) {
            return String(s).replace(
                /((?:https?:\/\/)?[\w.-]+\.[a-z]{2,})\/[^\s"'<>]+/gi,
                '$1/***'
            );
        }

        function log() {
            let line;
            try {
                const ts = new Date().toTimeString().slice(0, 8);
                line = '[SSBY][图][' + ts + '] ' + Array.prototype.slice.call(arguments).join(' ');
                line = maskUrl(line);
            }
            catch (e) { return; }
            logBuf.push(line);
            if (logBuf.length > 800) logBuf.shift();
            try { console.log(line); } catch (e) {}
        }

        // 站方图床目录（域名可变），/chatImage/ 下即使无扩展名也按图片处理
        const IMG_PATH = /^https?:\/\/[^\/\s]+\/chatImage\//i;

        // 裸域名 URL（content 无协议头）：/chatImage/ 目录 或 任意域名的图片扩展名
        const BARE_IMG_RE =
            /(?:[\w.-]+\/chatImage\/[^\s"'\\<>,;)\]]+|(?:[\w-]+\.)+[a-z]{2,}\/[^\s"'\\<>,;)\]]+\.(?:jpe?g|png|gif|webp|bmp|avif)(?:[?#][^\s"'\\<>,;)\]]*)?)/i;

        // 把裸域名 URL 补成完整地址（DOM 里的 <img> 用的是带协议的完整地址，key 必须跟它对上）
        function normalizeUrl(u) {
            if (typeof u === 'string' && u.indexOf('http') !== 0 && BARE_IMG_RE.test(u)) {
                return 'https://' + u.match(BARE_IMG_RE)[0];
            }
            return u;
        }

        function isImageUrl(u) {
            if (typeof u !== 'string' || u.indexOf('http') !== 0) return false;
            return IMG_EXT.test(u) || IMG_PATH.test(u);
        }

        // 递归翻载荷，把所有像图片的 URL 捞出来。不依赖具体字段名，协议变了也能用。
        function extract(value, out, depth) {
            if (!value || depth > 6) return;
            if (typeof value === 'string') {
                const hits = value.match(URL_G);
                if (hits) {
                    for (let i = 0; i < hits.length; i++) {
                        if (IMG_EXT.test(hits[i])) out.push(hits[i]);
                    }
                }
                // 图片 URL 可能省略协议头（strangerMessage 的 content 就是裸域名）
                const bare = value.match(BARE_IMG_RE);
                if (bare) {
                    const norm = 'https://' + bare[0];
                    if (out.indexOf(norm) < 0) out.push(norm);
                }
                return;
            }
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) extract(value[i], out, depth + 1);
                return;
            }
            if (typeof value === 'object') {
                for (const k in value) {
                    if (Object.prototype.hasOwnProperty.call(value, k)) extract(value[k], out, depth + 1);
                }
            }
        }

        function save(url, blob) {
            const old = store.get(url);
            if (old) URL.revokeObjectURL(old.objectUrl);
            const objectUrl = URL.createObjectURL(blob);
            store.set(url, { blob: blob, objectUrl: objectUrl, ts: Date.now() });
            while (store.size > MAX_ITEMS) {
                const oldest = store.keys().next().value;
                const dropped = store.get(oldest);
                URL.revokeObjectURL(dropped.objectUrl);
                store.delete(oldest);
            }
            log('已存 ' + (blob.size / 1024).toFixed(1) + 'KB 共' + store.size + '张 ' + url.slice(0, 70));
        }

        // 把原 URL 换成本地 Blob URL（uni-image 会写 <img src> 和 background-image 两处）
        function applyOne(url) {
            const item = store.get(url);
            if (!item) return false;
            let hit = 0;

            const imgs = document.querySelectorAll('img');
            for (let i = 0; i < imgs.length; i++) {
                const el = imgs[i];
                if (el.getAttribute('src') === url || el.src === url) {
                    el.src = item.objectUrl;
                    hit++;
                }
            }

            const bgs = document.querySelectorAll('[style*="background-image"]');
            for (let i = 0; i < bgs.length; i++) {
                const el = bgs[i];
                const bg = el.style && el.style.backgroundImage;
                // 属性值里 URL 可能带引号，所以用 indexOf 找子串；split/join 避免 $& 被当成替换模式
                if (bg && bg.indexOf(url) >= 0) {
                    el.style.backgroundImage = bg.split(url).join(item.objectUrl);
                    hit++;
                }
            }

            if (hit) {
                // 挪到末尾，LRU 淘汰时优先保住刚用过的
                store.delete(url);
                store.set(url, item);
                log('已替换 DOM 图片 ' + hit + ' 处 ' + url.slice(0, 70));
            }
            return hit > 0;
        }

        function applyRecent() {
            if (!store.size) return;
            const now = Date.now();
            const fresh = []; // 10 秒内的新图：每次 DOM 变化都试
            const stale = []; // 更早的图：低频兜底，保证"过一会儿才点开聊天"也能替换
            store.forEach(function (item, url) {
                if (now - item.ts < APPLY_WINDOW) fresh.push(url);
                else stale.push(url);
            });
            for (let i = 0; i < fresh.length; i++) applyOne(fresh[i]);
            if (stale.length && now - lastStaleScan > 2500) {
                lastStaleScan = now;
                for (let i = 0; i < stale.length; i++) applyOne(stale[i]);
            }
        }

        // 摘掉"点击查看"遮罩（纯 CSS 层，摘掉即露图，不模拟点击）
        function unmask() {
            let removed = 0;
            const nodes = document.querySelectorAll('uni-text, span');
            for (let i = 0; i < nodes.length; i++) {
                const t = nodes[i];
                if (t.children.length) continue;               // 只看叶子，避免父节点重复匹配
                if (!/点击查看/.test(t.textContent || '')) continue;
                let el = t.parentElement;
                for (let hops = 0; el && hops < 6; hops++, el = el.parentElement) {
                    const st = el.style;
                    if (!st) continue;
                    const blur = st.backdropFilter || st.webkitBackdropFilter || '';
                    const bg = (st.background || '') + (st.backgroundColor || '');
                    // 命中遮罩特征：backdrop blur，或半透明黑底
                    if (/blur\(/.test(blur) || /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.\d+/.test(bg)) {
                        el.remove();
                        removed++;
                        break;
                    }
                    if (el.tagName === 'UNI-IMAGE') break;      // 走过头了，放弃这张
                }
            }
            if (removed) log('已自动摘除"点击查看"遮罩 ' + removed + ' 处');
        }

        function scheduleApply() {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(function () {
                scheduled = false;
                unmask();      // 遮罩随消息一起渲染，先摘掉再看要不要换图
                applyRecent();
            });
        }

        // document-start 阶段 documentElement 还不存在，等它出现再挂
        function ensureObserver() {
            if (observer || typeof MutationObserver === 'undefined') return;
            if (!document.documentElement) return;
            observer = new MutationObserver(scheduleApply);
            observer.observe(document.documentElement, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ['src', 'style']
            });
        }

        function capture(url) {
            url = normalizeUrl(url);
            if (!enabled || !isImageUrl(url)) return;
            if (store.has(url) || inflight.has(url)) return;
            inflight.add(url);
            log('开始抓取 ' + url.slice(0, 120));

            // 第一路：原生图片管线预热 HTTP 缓存，不设 crossOrigin，不受 CORS 限制
            const warm = new Image();
            if ('decoding' in warm) warm.decoding = 'async';
            warm.src = url;

            // 第二路：并行取 blob 做长期保留。需要 CORS，失败就只留页面缓存，不影响显示。
            fetch(url, { mode: 'cors', credentials: 'omit', cache: 'force-cache' })
                .then(function (r) {
                    return r.ok ? r.blob() : Promise.reject(new Error('HTTP ' + r.status));
                })
                .then(function (blob) {
                    if (blob && blob.size) {
                        save(url, blob);
                        applyOne(url);
                    }
                })
                .catch(function (e) {
                    log('blob 获取失败（多半是无 CORS，仅保留页面缓存）', url.slice(0, 70), e && e.message);
                })
                .then(function () { inflight.delete(url); });
        }

        return {
            // 由 SocketBridge 的 onRawFrame 回调驱动
            onFrame: function (pkt, binary, direction) {
                const dir = direction === 'out' ? '发' : '收';
                ensureObserver();
                if (binary) {
                    log('[探针] 方向=' + dir + ' 二进制帧 大小=' +
                        ((binary && binary.size) || (binary && binary.byteLength) || '?'));
                    return;
                }
                if (!pkt) return;

                // 探针：默认每种事件只记第一帧，开抓包模式后每帧都记
                const n = (eventHits.get(pkt.event) || 0) + 1;
                eventHits.set(pkt.event, n);
                if (probe || n === 1) {
                    let dump = '';
                    try { dump = JSON.stringify(pkt.args); } catch (e) { dump = '[无法序列化]'; }
                    if (dump.length > 1500) dump = dump.slice(0, 1500) + '...[截断]';
                    log('[探针] 方向=' + dir + ' 第' + n + '帧 类型=' + pkt.type +
                        ' 事件=' + pkt.event + ' 载荷=' + dump);
                }

                if (!enabled) return;
                const urls = [];
                if (pkt.event === 'strangerMessage' || pkt.event === 'clientMessage') {
                    // 协议已确认：对方(strangerMessage)/自己(clientMessage)图片消息都是
                    // { msgId, content, options:{ isImage, chatId, pulp } }，用 isImage 判断
                    const m = pkt.args && pkt.args[0] && typeof pkt.args[0] === 'object' ? pkt.args[0] : {};
                    if (m && m.options && m.options.isImage && typeof m.content === 'string' && m.content) {
                        urls.push(m.content);
                    }
                } else {
                    extract(pkt.args, urls, 0);
                }
                if (!urls.length) return;
                log('方向=' + dir + ' 事件=' + pkt.event + ' 命中图片 ' + urls.length + ' 个 -> ' + urls.join(' , '));
                for (let i = 0; i < urls.length; i++) capture(urls[i]);
            },

            // 确需要 base64 时再用它，日常显示走 Blob URL 更快更省内存
            toBase64: function (url) {
                return new Promise(function (resolve, reject) {
                    const item = store.get(url);
                    if (!item) { reject(new Error('未缓存该图片')); return; }
                    const fr = new FileReader();
                    fr.onload = function () { resolve(fr.result); };
                    fr.onerror = reject;
                    fr.readAsDataURL(item.blob);
                });
            },

            dumpLog: function () { return logBuf.join('\n'); },

            clear: function () {
                store.forEach(function (item) { URL.revokeObjectURL(item.objectUrl); });
                store.clear();
                inflight.clear();
            }
        };
    })();
    SocketBridge.bind({
        onRawFrame: function (pkt, binary, direction) { ImageVault.onFrame(pkt, binary, direction); }
    });

    // 日志导出：控制台执行 __ssbyImgLogCopy() 直接复制到剪贴板，或 __ssbyImgLog() 拿到纯文本
    window.__ssbyImgLog = function () { return ImageVault.dumpLog(); };
    window.__ssbyImgLogCopy = function () {
        const text = ImageVault.dumpLog();
        const lines = text ? text.split('\n').length : 0;
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.top = '-1000px';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return ok ? ('已复制 ' + lines + ' 行到剪贴板') : '复制失败，请手动选中控制台输出';
        } catch (e) {
            return '复制失败：' + e.message;
        }
    };

    function createAssistiveTouchMenu() {
        const style = document.createElement('style');
        style.textContent = `
        .at-menu-root {
            position: fixed;
            top: 32px;
            left: calc(100vw - 92px);
            z-index: 999999;
            user-select: none;
            touch-action: none;
        }
        .at-menu-btn {
            width: 64px;
            height: 64px;
            border-radius: 50%;
            background: rgba(34,34,34,0.85); /* 外圈透明黑色 */
            box-shadow: 0 4px 24px 0 rgba(0,0,0,0.18);
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: box-shadow 0.2s, background 0.2s;
            position: relative;
        }
        /* 扩大触摸热区 */
        .at-menu-btn::before {
            content: '';
            position: absolute;
            top: -22px;
            left: -22px;
            right: -22px;
            bottom: -22px;
            border-radius: 50%;
        }
        .at-menu-btn-inner {
            width: 34px;
            height: 34px;
            border-radius: 50%;
            background: #111; /* 中间纯黑色 */
            box-shadow: 0 1.5px 4px 0 #0004 inset;
        }
        .at-menu-btn.breath {
            animation: at-breath 1.8s infinite alternate;
            box-shadow: 0 0 24px 8px #3a7afe66, 0 4px 24px 0 rgba(0,0,0,0.18);
        }
        @keyframes at-breath {
            0% { box-shadow: 0 0 16px 4px #3a7afe33, 0 4px 24px 0 rgba(0,0,0,0.18); }
            100% { box-shadow: 0 0 32px 16px #3a7afe99, 0 4px 24px 0 rgba(0,0,0,0.18); }
        }
        .at-menu-btn.green-breath {
            animation: at-green-breath 1.8s infinite alternate;
            box-shadow: 0 0 24px 8px #22c55e66, 0 4px 24px 0 rgba(0,0,0,0.18);
        }
        @keyframes at-green-breath {
            0% { box-shadow: 0 0 16px 4px #22c55e33, 0 4px 24px 0 rgba(0,0,0,0.18); }
            100% { box-shadow: 0 0 32px 16px #22c55e99, 0 4px 24px 0 rgba(0,0,0,0.18); }
        }
        .at-menu-panel {
            position: absolute;
            top: 0;
            right: 76px;
            left: auto;
            display: flex;
            flex-direction: column;
            gap: 20px;
            opacity: 0;
            pointer-events: none;
            transform: scale(0.8) translateY(-10px);
            transition: all 0.28s cubic-bezier(.4,2,.6,1);
        }
        .at-menu-root.panel-left .at-menu-panel {
            right: auto;
            left: 76px;
        }
        .at-menu-root.open .at-menu-panel {
            opacity: 1;
            pointer-events: auto;
            transform: scale(1) translateY(0);
        }
        .at-menu-item {
            width: 48px;
            height: 48px;
            border-radius: 50%;
            background: linear-gradient(145deg, #f0f0f3 60%, #e0e0e0 100%);
            color: #888;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 24px;
            box-shadow: 0 2px 8px rgba(0,0,0,0.10), 0 1px 2px #fff inset;
            cursor: pointer;
            transition: box-shadow 0.2s, background 0.2s, transform 0.2s;
        }
        .at-menu-item:active {
            background: #e6f0ff;
        }
        .at-menu-item.breath {
            animation: at-breath 1.8s infinite alternate;
            box-shadow: 0 0 18px 6px #3a7afe66, 0 2px 8px rgba(0,0,0,0.10);
        }
        .at-menu-item.green-breath {
            animation: at-green-breath 1.8s infinite alternate !important;
            box-shadow: 0 0 24px 8px #22c55e66, 0 4px 24px 0 rgba(0,0,0,0.18) !important;
        }
        .at-menu-item:hover {
            background: #eef4ff;
            box-shadow: 0 4px 14px rgba(0,0,0,0.16), 0 1px 2px #fff inset;
            transform: translateY(-1px);
        }
        /* 已拉黑状态：整颗按钮变红即可，不加发散光效 */
        .at-menu-item.blocked {
            background: linear-gradient(145deg, #ff6b6b 60%, #e53935 100%);
            box-shadow: 0 2px 8px rgba(0,0,0,0.16);
        }
        .at-menu-item.blocked:hover {
            background: linear-gradient(145deg, #ff7b7b 60%, #ef5350 100%);
            box-shadow: 0 4px 12px rgba(0,0,0,0.20);
        }
        .at-menu-item.blocked svg path,
        .at-menu-item.blocked svg circle {
            stroke: #fff;
        }
        /* 设置面板样式 */
        .at-modal-mask {
            position: fixed;
            left: 0; top: 0; right: 0; bottom: 0;
            background: rgba(0,0,0,0.18);
            z-index: 1000000;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .at-modal {
            background: #fff;
            border-radius: 18px;
            box-shadow: 0 8px 32px rgba(0,0,0,0.18);
            min-width: 320px;
            max-width: 90vw;
            padding: 28px 24px 20px 24px;
            position: relative;
            animation: at-modal-in 0.25s cubic-bezier(.4,2,.6,1);
        }
        @keyframes at-modal-in {
            0% { transform: scale(0.8) translateY(40px); opacity: 0; }
            100% { transform: scale(1) translateY(0); opacity: 1; }
        }
        .at-modal-close {
            position: absolute;
            right: 18px;
            top: 12px;
            font-size: 22px;
            color: #bbb;
            cursor: pointer;
            transition: color 0.2s;
        }
        .at-modal-close:hover {
            color: #3a7afe;
        }
        .at-modal-title {
            font-size: 20px;
            font-weight: 600;
            color: #222;
            margin-bottom: 18px;
            text-align: center;
        }
        .at-modal-content {
            font-size: 15px;
            color: #444;
            margin-bottom: 10px;
        }
        .at-vip-modal-qr {
            display: flex;
            flex-direction: column;
            align-items: center;
            margin-bottom: 12px;
        }
        .at-vip-modal-qr img {
            width: 160px;
            height: 160px;
            border-radius: 12px;
            box-shadow: 0 2px 12px rgba(0,0,0,0.10);
            background: #f8f8f8;
            margin-bottom: 10px;
            cursor: pointer;
            transition: box-shadow 0.2s;
        }
        .at-vip-modal-qr img:active {
            box-shadow: 0 0 0 4px #3a7afe33;
        }
        .at-vip-modal-btn {
            display: inline-block;
            padding: 6px 18px;
            background: #3a7afe;
            color: #fff;
            border-radius: 8px;
            font-size: 15px;
            margin-bottom: 8px;
            cursor: pointer;
            transition: background 0.2s;
            border: none;
            user-select: none;
        }
        .at-vip-modal-btn:active {
            background: #2563eb;
        }
        .at-vip-modal-tip {
            color: #444;
            font-size: 15px;
            text-align: center;
            margin-top: 6px;
            cursor: pointer;
            user-select: none;
        }
        .at-vip-modal-tip .at-vip-copy {
            color: #3a7afe;
            font-weight: bold;
            cursor: pointer;
            user-select: none;
        }
        .at-vip-modal-title-copy {
            color: #3a7afe;
            font-weight: bold;
            cursor: pointer;
            user-select: none;
        }
        /* 大图预览样式 */
        .at-vip-img-preview-mask {
            position: fixed;
            left: 0; top: 0; right: 0; bottom: 0;
            background: rgba(0,0,0,0.7);
            z-index: 1000001;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .at-vip-img-preview {
            max-width: 90vw;
            max-height: 90vh;
            border-radius: 16px;
            box-shadow: 0 4px 32px rgba(0,0,0,0.25);
            background: #fff;
        }
        .at-auto-leave-switch {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-top: 12px;
            gap: 12px;
        }
        .at-auto-leave-switch-label {
            font-size: 15px;
            color: #444;
        }
        .at-auto-leave-switch-toggle {
            position: relative;
            width: 50px;
            height: 26px;
            border-radius: 13px;
            background: #ddd;
            cursor: pointer;
            transition: background 0.18s;
            flex-shrink: 0;
            outline: none;
        }
        .at-auto-leave-switch-toggle:after {
            content: '';
            position: absolute;
            top: 3px;
            left: 3px;
            width: 20px;
            height: 20px;
            border-radius: 50%;
            background: #fff;
            box-shadow: 0 1px 2px rgba(0,0,0,0.2);
            transition: transform 0.18s;
        }
        .at-auto-leave-switch-toggle.active {
            background: #3a7afe;
        }
        .at-auto-leave-switch-toggle.active:after {
            transform: translateX(24px);
        }
        .at-auto-leave-switch-toggle:focus {
            box-shadow: 0 0 0 4px rgba(58,122,254,0.14);
        }
        /* 设置面板-问候语列表样式 */
        .at-settings-section {
            margin-bottom: 20px;
        }
        .at-settings-section-title {
            font-size: 17px;
            font-weight: 600;
            color: #222;
            margin-bottom: 4px;
        }
        .at-settings-section-desc {
            font-size: 13px;
            color: #888;
            margin-bottom: 12px;
        }
        .at-greeting-list {
            display: flex;
            flex-direction: column;
            gap: 8px;
            margin-bottom: 8px;
            max-height: 200px;         /* 问候语多了也只占这么高，内部滚动 */
            overflow-y: auto;
            padding-right: 2px;
            -webkit-overflow-scrolling: touch;
        }
        .at-greeting-item {
            display: flex;
            align-items: center;
            background: #fff;
            border: 1px solid #e8e8e8;
            border-radius: 10px;
            padding: 12px 14px;
            gap: 10px;
        }
        .at-greeting-drag {
            cursor: grab;
            color: #bbb;
            font-size: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            width: 24px;
            flex-shrink: 0;
            user-select: none;
        }
        .at-greeting-drag:active {
            cursor: grabbing;
        }
        .at-greeting-text {
            flex: 1;
            font-size: 15px;
            color: #333;
            outline: none;
            border: none;
            background: transparent;
            min-width: 0;
        }
        .at-greeting-delete {
            color: #ff4d4f;
            font-size: 14px;
            cursor: pointer;
            flex-shrink: 0;
            user-select: none;
            padding: 2px 6px;
        }
        .at-greeting-add-btn {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            border: 1.5px dashed #b8c8d8;
            border-radius: 10px;
            padding: 12px;
            color: #3a7afe;
            font-size: 15px;
            cursor: pointer;
            background: #fff;
            transition: all 0.2s;
            user-select: none;
        }
        .at-greeting-add-btn:hover {
            border-color: #3a7afe;
            background: #f0f7ff;
        }
        .at-greeting-tip {
            display: flex;
            align-items: center;
            gap: 4px;
            font-size: 12px;
            color: #aaa;
            margin-top: 8px;
        }
        /* 设置面板：话术页签与更多设置 */
        .at-settings-modal {
            width: 380px;
            min-width: 0;
            max-width: 92vw;
            max-height: 90vh;
            max-height: calc(100dvh - 28px);
            overflow-x: hidden;
            overflow-y: auto;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior: contain;
            scrollbar-width: none;
            -ms-overflow-style: none;
        }
        .at-settings-modal::-webkit-scrollbar {
            width: 0;
            height: 0;
            display: none;
        }
        .at-settings-modal .at-modal-title {
            margin-bottom: 14px;
        }
        .at-dialogue-section {
            margin-bottom: 12px;
        }
        .at-dialogue-tabs {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin-bottom: 4px;
        }
        .at-dialogue-heading {
            flex: 1;
            min-width: 0;
            text-align: center;
        }
        .at-dialogue-title {
            font-size: 17px;
            font-weight: 600;
            color: #222;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .at-dialogue-page {
            margin-top: 2px;
            font-size: 11px;
            color: #a0a7b8;
        }
        .at-dialogue-arrow {
            width: 34px;
            height: 34px;
            border-radius: 50%;
            border: 1px solid #e6eaf2;
            background: #f8faff;
            color: #6b7891;
            font-size: 22px;
            line-height: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            flex-shrink: 0;
            transition: color 0.2s, background 0.2s, border-color 0.2s;
        }
        .at-dialogue-arrow:hover {
            color: #3a7afe;
            background: #eef4ff;
            border-color: #c9d9ff;
        }
        .at-dialogue-arrow:active {
            background: #e2edff;
        }
        .at-dialogue-desc {
            margin: 2px 0 10px 0;
            text-align: center;
        }
        .at-greeting-empty {
            padding: 18px 12px;
            border: 1px dashed #e5eaf3;
            border-radius: 10px;
            background: #fafbff;
            color: #a0a7b8;
            font-size: 13px;
            text-align: center;
        }
        .at-more-settings {
            margin-top: 12px;
            padding-top: 8px;
            border-top: 1px solid #f0f2f7;
        }
        .at-more-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 7px 2px;
            color: #8a92a6;
            font-size: 14px;
            cursor: pointer;
            user-select: none;
        }
        .at-more-header:hover {
            color: #3a7afe;
        }
        .at-more-chevron {
            color: #a0a7b8;
            font-size: 18px;
            transition: transform 0.2s;
        }
        .at-more-header.open .at-more-chevron {
            transform: rotate(90deg);
        }
        .at-more-body .at-auto-leave-switch:first-child {
            margin-top: 4px;
        }
        @media (max-height: 700px) {
            .at-settings-modal .at-greeting-list {
                max-height: 150px;
            }
        }
        .at-modal-footer {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 16px;
            margin-top: 20px;
            padding-top: 16px;
            border-top: 1px solid #f0f0f0;
        }
        .at-modal-btn {
            padding: 10px 36px;
            border-radius: 10px;
            font-size: 15px;
            cursor: pointer;
            border: none;
            transition: all 0.2s;
            user-select: none;
        }
        .at-modal-btn-cancel {
            background: #f5f5f5;
            color: #555;
        }
        .at-modal-btn-cancel:hover {
            background: #eee;
        }
        .at-modal-btn-primary {
            background: #3a7afe;
            color: #fff;
        }
        .at-modal-btn-primary:hover {
            background: #2563eb;
        }
        .at-modal-btn-danger {
            background: #ff4d4f;
            color: #fff;
        }
        .at-modal-btn-danger:hover {
            background: #e53935;
        }
        /* 重置黑名单按钮 */
        .at-block-reset-btn {
            width: 140px;
            min-width: 140px;
            box-sizing: border-box;
            padding: 7px 8px;
            border-radius: 8px;
            border: 1px solid #ffccc7;
            background: #fff1f0;
            color: #ff4d4f;
            font-size: 14px;
            text-align: center;
            cursor: pointer;
            transition: all 0.2s;
            user-select: none;
        }
        .at-block-reset-btn:hover {
            background: #ff4d4f;
            border-color: #ff4d4f;
            color: #fff;
        }
        /* 跳过不说话：超时时间输入框 */
        .at-silent-controls {
            display: flex;
            align-items: center;
            gap: 8px;
            flex-shrink: 0;
        }
        .at-silent-timeout-input {
            width: 62px;
            padding: 6px 8px;
            border: 1px solid #ddd;
            border-radius: 8px;
            font-size: 14px;
            color: #333;
            text-align: center;
            outline: none;
            transition: border-color 0.2s, box-shadow 0.2s;
        }
        .at-silent-timeout-input:focus {
            border-color: #3a7afe;
            box-shadow: 0 0 0 3px rgba(58,122,254,0.12);
        }
        .at-silent-unit {
            font-size: 13px;
            color: #888;
        }
        /* 二次确认弹框遮罩（叠在设置弹框之上） */
        .at-confirm-mask {
            position: fixed;
            left: 0; top: 0; right: 0; bottom: 0;
            background: rgba(0,0,0,0.28);
            z-index: 1000004;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        /* ============ 运行统计面板 ============ */
        .at-stats-modal {
            width: 380px;
            min-width: 0;
            max-width: 92vw;
            max-height: 94vh;
            max-height: calc(100dvh - 28px);
            padding: 0;
            overflow-x: hidden;
            overflow-y: auto;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior: contain;
            scrollbar-width: none;
            -ms-overflow-style: none;
            border-radius: 20px;
            background: #f6f8fd;
        }
        .at-stats-modal::-webkit-scrollbar {
            width: 0;
            height: 0;
            display: none;
        }
        .at-stats-modal .at-modal-close {
            right: 16px;
            top: 10px;
            color: rgba(255,255,255,0.78);
            z-index: 2;
        }
        .at-stats-modal .at-modal-close:hover {
            color: #fff;
        }
        .at-stats-hero {
            position: relative;
            overflow: hidden;
            padding: 22px 22px 24px 22px;
            color: #fff;
            background: linear-gradient(135deg, #4f7cff 0%, #735cff 48%, #b066ff 100%);
        }
        .at-stats-hero:before,
        .at-stats-hero:after {
            content: '';
            position: absolute;
            border-radius: 50%;
            background: rgba(255,255,255,0.12);
            pointer-events: none;
        }
        .at-stats-hero:before {
            width: 150px;
            height: 150px;
            right: -52px;
            top: -72px;
        }
        .at-stats-hero:after {
            width: 96px;
            height: 96px;
            right: 38px;
            bottom: -58px;
            background: rgba(255,255,255,0.08);
        }
        .at-stats-hero-title {
            position: relative;
            z-index: 1;
            font-size: 18px;
            font-weight: 600;
            letter-spacing: 0.5px;
        }
        .at-stats-hero-sub {
            position: relative;
            z-index: 1;
            margin-top: 4px;
            font-size: 12px;
            opacity: 0.76;
        }
        .at-stats-clock {
            position: relative;
            z-index: 1;
            display: flex;
            align-items: center;
            gap: 12px;
            margin-top: 20px;
        }
        .at-stats-clock-icon {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 44px;
            height: 44px;
            border-radius: 14px;
            background: rgba(255,255,255,0.18);
            box-shadow: 0 6px 18px rgba(24,35,90,0.16) inset;
            font-size: 23px;
            flex-shrink: 0;
        }
        .at-stats-clock-value {
            font-size: 31px;
            line-height: 1.05;
            font-weight: 700;
            letter-spacing: 0.5px;
            font-variant-numeric: tabular-nums;
            text-shadow: 0 2px 10px rgba(24,35,90,0.18);
        }
        .at-stats-clock-label {
            margin-top: 3px;
            font-size: 12px;
            opacity: 0.8;
        }
        .at-stats-body {
            padding: 16px 18px 18px 18px;
        }
        .at-stats-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 10px;
        }
        .at-stats-card {
            padding: 12px 14px 13px 14px;
            border: 1px solid #edf0f8;
            border-radius: 14px;
            background: #fff;
            box-shadow: 0 3px 10px rgba(64,88,160,0.05);
        }
        .at-stats-card-head {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 13px;
            color: #7d859b;
            white-space: nowrap;
        }
        .at-stats-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            flex-shrink: 0;
        }
        .at-stats-dot.blue { background: #4f7cff; box-shadow: 0 0 0 3px rgba(79,124,255,0.12); }
        .at-stats-dot.pink { background: #ef5da8; box-shadow: 0 0 0 3px rgba(239,93,168,0.12); }
        .at-stats-dot.purple { background: #9b5cff; box-shadow: 0 0 0 3px rgba(155,92,255,0.12); }
        .at-stats-dot.cyan { background: #15b8c9; box-shadow: 0 0 0 3px rgba(21,184,201,0.12); }
        .at-stats-card-values {
            display: flex;
            align-items: baseline;
            gap: 5px;
            margin-top: 8px;
        }
        .at-stats-card-today-label {
            font-size: 11px;
            color: #a0a7b8;
        }
        .at-stats-card-today {
            font-size: 25px;
            line-height: 1;
            font-weight: 700;
            color: #26334f;
            font-variant-numeric: tabular-nums;
        }
        .at-stats-card-unit {
            font-size: 12px;
            color: #9aa2b5;
        }
        .at-stats-card-history {
            margin-top: 7px;
            font-size: 12px;
            color: #a0a7b8;
        }
        .at-stats-card-history b {
            color: #68738c;
            font-weight: 600;
            font-variant-numeric: tabular-nums;
        }
        .at-stats-rate {
            margin-top: 10px;
            padding: 13px 15px 14px 15px;
            border: 1px solid #edf0f8;
            border-radius: 14px;
            background: #fff;
            box-shadow: 0 3px 10px rgba(64,88,160,0.05);
        }
        .at-stats-rate-head {
            display: flex;
            align-items: flex-start;
            justify-content: space-between;
            gap: 12px;
        }
        .at-stats-rate-title {
            font-size: 13px;
            color: #7d859b;
        }
        .at-stats-rate-sub {
            margin-top: 4px;
            font-size: 11px;
            color: #a0a7b8;
        }
        .at-stats-rate-value {
            font-size: 26px;
            line-height: 1;
            font-weight: 700;
            color: #e84c9c;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
        }
        .at-stats-rate-bar {
            height: 8px;
            margin-top: 12px;
            border-radius: 5px;
            background: #eef1f8;
            overflow: hidden;
        }
        .at-stats-rate-fill {
            width: 0;
            height: 100%;
            border-radius: 5px;
            background: linear-gradient(90deg, #ff9bc9 0%, #e84c9c 45%, #9b5cff 100%);
            transition: width 0.6s cubic-bezier(.4,2,.6,1);
        }
        .at-stats-tip {
            margin-top: 14px;
            font-size: 11px;
            line-height: 1.6;
            color: #a6adbd;
            text-align: center;
        }
        .at-stats-actions {
            display: flex;
            justify-content: center;
            margin-top: 10px;
        }
        .at-stats-clear-btn {
            padding: 7px 16px;
            border: 1px solid #ffccc7;
            border-radius: 8px;
            background: #fff1f0;
            color: #ff4d4f;
            font-size: 12px;
            cursor: pointer;
            transition: color 0.2s, background 0.2s, border-color 0.2s;
            user-select: none;
        }
        .at-stats-clear-btn:hover {
            color: #fff;
            background: #ff4d4f;
            border-color: #ff4d4f;
        }
        .at-stats-clear-btn:active {
            background: #e53935;
            border-color: #e53935;
        }
        .at-stats-confirm-modal {
            width: 320px;
            min-width: 0;
            max-width: 86vw;
        }
        @media (max-width: 360px) {
            .at-stats-hero { padding: 20px 18px 22px 18px; }
            .at-stats-clock-value { font-size: 28px; }
            .at-stats-body { padding: 14px 14px 16px 14px; }
            .at-stats-card { padding: 10px 11px 11px 11px; }
            .at-stats-card-head { font-size: 12px; }
            .at-stats-card-today { font-size: 22px; }
            .at-stats-rate { padding: 12px 13px 13px 13px; }
        }
        /* 手机等矮屏压缩统计面板，尽量一屏放下、不出现滚动条 */
        @media (max-height: 760px) {
            .at-stats-hero { padding: 16px 18px 16px 18px; }
            .at-stats-hero-title { font-size: 17px; }
            .at-stats-hero-sub { margin-top: 2px; font-size: 11px; }
            .at-stats-clock { margin-top: 12px; gap: 10px; }
            .at-stats-clock-icon { width: 38px; height: 38px; border-radius: 12px; font-size: 20px; }
            .at-stats-clock-value { font-size: 27px; }
            .at-stats-clock-label { margin-top: 2px; font-size: 11px; }
            .at-stats-body { padding: 12px 14px 12px 14px; }
            .at-stats-grid { gap: 8px; }
            .at-stats-card { padding: 9px 12px 10px 12px; border-radius: 12px; }
            .at-stats-card-values { margin-top: 5px; }
            .at-stats-card-today { font-size: 22px; }
            .at-stats-card-history { margin-top: 3px; font-size: 11px; }
            .at-stats-rate { margin-top: 8px; padding: 10px 13px 11px 13px; border-radius: 12px; }
            .at-stats-rate-title { font-size: 12px; }
            .at-stats-rate-sub { margin-top: 3px; font-size: 10px; }
            .at-stats-rate-value { font-size: 23px; }
            .at-stats-rate-bar { margin-top: 8px; height: 7px; }
            .at-stats-tip { margin-top: 8px; font-size: 10px; line-height: 1.45; }
            .at-stats-actions { margin-top: 4px; }
            .at-stats-clear-btn { padding: 5px 14px; }
        }
        /* 特别矮的屏幕再压缩一档，避免必须滚动 */
        @media (max-height: 620px) {
            .at-stats-hero { padding: 12px 16px 12px 16px; }
            .at-stats-hero-title { font-size: 16px; }
            .at-stats-hero-sub { margin-top: 1px; font-size: 10px; }
            .at-stats-clock { margin-top: 8px; gap: 8px; }
            .at-stats-clock-icon { width: 34px; height: 34px; border-radius: 10px; font-size: 18px; }
            .at-stats-clock-value { font-size: 24px; }
            .at-stats-clock-label { margin-top: 1px; font-size: 10px; }
            .at-stats-body { padding: 10px 12px 10px 12px; }
            .at-stats-grid { gap: 6px; }
            .at-stats-card { padding: 7px 10px 8px 10px; border-radius: 10px; }
            .at-stats-card-head { font-size: 12px; }
            .at-stats-card-values { margin-top: 3px; }
            .at-stats-card-today { font-size: 20px; }
            .at-stats-card-history { margin-top: 2px; font-size: 10px; }
            .at-stats-rate { margin-top: 6px; padding: 8px 11px 9px 11px; border-radius: 10px; }
            .at-stats-rate-title { font-size: 12px; }
            .at-stats-rate-sub { margin-top: 2px; font-size: 10px; }
            .at-stats-rate-value { font-size: 21px; }
            .at-stats-rate-bar { margin-top: 6px; height: 6px; }
            .at-stats-tip { margin-top: 6px; font-size: 10px; line-height: 1.35; }
            .at-stats-actions { margin-top: 2px; }
            .at-stats-clear-btn { padding: 4px 12px; font-size: 11px; }
        }
        /* 双击提示样式 */
        .at-double-click-tip {
            position: fixed;
            left: 50%;
            top: 40%;
            transform: translate(-50%, -50%) scale(0.9);
            background: rgba(34,34,34,0.92);
            color: #fff;
            padding: 12px 28px;
            border-radius: 14px;
            font-size: 15px;
            z-index: 1000002;
            box-shadow: 0 6px 24px rgba(0,0,0,0.22);
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.3s ease, transform 0.3s cubic-bezier(.4,2,.6,1);
            white-space: nowrap;
            letter-spacing: 0.5px;
        }
        .at-double-click-tip.show {
            opacity: 1;
            transform: translate(-50%, -50%) scale(1);
        }
        `;
        document.head.appendChild(style);

        // 创建菜单DOM
        const root = document.createElement('div');
        root.className = 'at-menu-root';

        // 主按钮
        const mainBtn = document.createElement('div');
        mainBtn.className = 'at-menu-btn';
        const innerDot = document.createElement('div');
        innerDot.className = 'at-menu-btn-inner';
        mainBtn.appendChild(innerDot);

        // 菜单面板
        const panel = document.createElement('div');
        panel.className = 'at-menu-panel';

        // 状态变量
        let isOpen = false;
        let isOn = false;
        // 默认话术（初始化与保存兜底共用，避免清空后只剩一条、导致“永远随机到同一条”）
        const DEFAULT_GREETINGS = ['哈喽', '你好呀', '很高兴认识你！', '嗨～'];
        const DEFAULT_SECOND_REPLIES = ['在干嘛呢？', '怎么不理我呀～', '你平时喜欢做什么？'];
        const DEFAULT_MALE_GREETINGS = ['哈喽', '你也来匹配呀', '兄弟你好'];
        const DEFAULT_MALE_SECOND_REPLIES = ['怎么不说话呀', '平时喜欢玩什么', '还在吗'];

        // 设置面板的四个话术页签
        const DIALOGUE_TABS = [
            {
                key: 'femaleOpening',
                title: '打招呼问候语',
                desc: '匹配到女生后，随机发送一条作为开场白',
                storage: 'ssby_greeting_list',
                defaults: DEFAULT_GREETINGS
            },
            {
                key: 'femaleSecond',
                title: '第二句回复',
                desc: '对方回复后，随机发送一条作为第二句',
                storage: 'ssby_second_reply_list',
                defaults: DEFAULT_SECOND_REPLIES
            },
            {
                key: 'maleOpening',
                title: '与男生打招呼问候语',
                desc: '匹配到男生后，随机发送一条作为开场白',
                storage: 'ssby_male_greeting_list',
                defaults: DEFAULT_MALE_GREETINGS
            },
            {
                key: 'maleSecond',
                title: '与男生第二句回复',
                desc: '男生回复后，随机发送一条作为第二句',
                storage: 'ssby_male_second_reply_list',
                defaults: DEFAULT_MALE_SECOND_REPLIES
            }
        ];

        // 清洗话术列表：只保留非空字符串，全部无效时回退默认
        function normalizeDialogueList(list, defaults) {
            const fallback = Array.isArray(defaults) && defaults.length ? defaults.slice() : DEFAULT_GREETINGS.slice();
            if (!Array.isArray(list)) return fallback;
            const out = [];
            for (let i = 0; i < list.length && out.length < 6; i++) {
                const v = list[i];
                if (typeof v === 'string' && v.trim()) out.push(v.trim());
            }
            return out.length > 0 ? out : fallback;
        }

        function loadDialogueList(tab) {
            try {
                const saved = localStorage.getItem(tab.storage);
                if (saved) return normalizeDialogueList(JSON.parse(saved), tab.defaults);
            } catch (e) {
                console.log('[SSBY] 读取话术失败:', tab.storage, e);
            }
            return tab.defaults.slice();
        }

        const dialogueLists = {};
        DIALOGUE_TABS.forEach(function (tab) {
            dialogueLists[tab.key] = loadDialogueList(tab);
        });

        function pickRandomLine(list) {
            if (!Array.isArray(list) || !list.length) return '';
            return list[Math.floor(Math.random() * list.length)];
        }
        // 循环定时器
        let timer = null;
        let state = 'blue';
        let greenTimer = null;
        let greenTimerSessionKey = ''; // 变绿计时对应的会话
        let greenTimerBasisAt = 0;     // 变绿计时采用的起点
        let greenFallbackStartAt = 0;  // 拿不到会话信息时的兜底起点
        let silentTimer = null; // 跳过不说话的计时器
        let disconnectTipShown = false; // 断连提示是否已弹过（弹框消失后复位）
        // 当前选中的开场白（固定住，避免每轮循环随机变化）
        let currentGreeting = '';
        let currentMaleGreeting = '';
        // 第二句回复本轮状态
        let secondReplySent = false;
        let secondReplySending = false;
        let lastDomPartnerBubbleCount = -1; // DOM 兜底：上一轮统计到的对方消息气泡数

        // 连续单击计数（用于检测误操作提示双击）
        let singleClickCount = 0;
        let singleClickTimer = null;
        // 是否已经提示过（首次双击提示，之后才真正响应）
        let hasShownTip = false;

        // 性能优化：缓存状态
        let lastGenderInfo = null;
        let lastPartnerLeft = false;
        let lastGreeted = false;
        let lastSelfMessageCount = 0;
        let loopCount = 0;
        let partnerMessageCount = 0; // 本轮对方发来的消息条数（决定何时降频）
        let partnerActivityCount = 0; // 本轮对方任意反馈次数（除心跳），用于超时跳过判定
        let currentPartnerGender = ''; // 本轮对方性别，离开时用于判断是否自动拉黑
        let currentLoopInterval = 1000; // 当前循环间隔
        const PARTNER_REPLY_THRESHOLD = 2; // 对方回复达到该条数后才降低循环频率
        const SLOW_LOOP_INTERVAL = 5000; // 慢速循环间隔（对方已回复后）
        const FAST_LOOP_INTERVAL = 1000; // 快速循环间隔

        // 离开继续刷（男女通用）
        let autoLeaveEnabled = false;
        try {
            autoLeaveEnabled = localStorage.getItem('autoLeaveEnabled') === 'true';
            console.log('[SSBY] 离开继续刷开关:', autoLeaveEnabled);
        } catch (e) {
            console.log('[SSBY] 读取autoLeaveEnabled失败:', e);
        }

        // 第二句回复：对方开口后，按对应性别的列表随机补一句
        let secondReplyEnabled = false;
        try {
            secondReplyEnabled = localStorage.getItem('secondReplyEnabled') === 'true';
            console.log('[SSBY] 第二句回复:', secondReplyEnabled);
        } catch (e) {
            console.log('[SSBY] 读取secondReplyEnabled失败:', e);
        }

        // 匹配男生：开启后男女都正常聊天，各用各的话术
        let matchMaleEnabled = false;
        try {
            matchMaleEnabled = localStorage.getItem('matchMaleEnabled') === 'true';
            console.log('[SSBY] 匹配男生:', matchMaleEnabled);
        } catch (e) {
            console.log('[SSBY] 读取matchMaleEnabled失败:', e);
        }

        // 网络不稳定兼容模式：开启后只用 DOM 切换，避免接口重连抢线
        let netCompatEnabled = false;
        try {
            netCompatEnabled = localStorage.getItem('netCompatEnabled') === 'true';
            console.log('[SSBY] 网络不稳定兼容模式:', netCompatEnabled);
        } catch (e) {
            console.log('[SSBY] 读取netCompatEnabled失败:', e);
        }

        // 跳过不说话：默认关闭；开场白发出后超时内对方没说话就跳过，默认 10 秒
        let skipSilentEnabled = false;
        try {
            skipSilentEnabled = localStorage.getItem('skipSilentEnabled') === 'true';
            console.log('[SSBY] 跳过不说话:', skipSilentEnabled);
        } catch (e) {
            console.log('[SSBY] 读取skipSilentEnabled失败:', e);
        }
        let skipSilentTimeoutSec = 10;
        try {
            const savedTimeout = parseInt(localStorage.getItem('skipSilentTimeout'), 10);
            if (savedTimeout >= 3 && savedTimeout <= 120) skipSilentTimeoutSec = savedTimeout;
        } catch (e) {
            console.log('[SSBY] 读取skipSilentTimeout失败:', e);
        }

        // 黑名单：用户手动拉黑的对方ID，存 localStorage 持久化
        const BLOCK_LIST_KEY = 'ssby_block_list';
        let blockList = [];
        try {
            const savedBlock = localStorage.getItem(BLOCK_LIST_KEY);
            if (savedBlock) {
                const arr = JSON.parse(savedBlock);
                if (Array.isArray(arr)) {
                    blockList = arr.filter(function (id) { return id != null && String(id); })
                        .map(function (id) { return String(id); });
                }
            }
            console.log('[SSBY] 黑名单已加载:', blockList);
        } catch (e) {
            blockList = [];
            console.log('[SSBY] 读取黑名单失败:', e);
        }
        // 刚手动拉黑的当前会话：仅当前 chatId 先放行，换到新会话后黑名单立即生效
        let blockJustNowSession = null; // { userId, chatId }

        // 离开即拉黑：离开后写入独立的 LRU 黑名单，和手动黑名单互不影响
        const AUTO_BLOCK_LIST_KEY = 'ssby_auto_block_list';
        const AUTO_BLOCK_CAPACITY = 300; // 最多保留最近遇到的 300 个用户
        let leaveAutoBlockEnabled = false;
        try {
            leaveAutoBlockEnabled = localStorage.getItem('leaveAutoBlockEnabled') === 'true';
            console.log('[SSBY] 离开即拉黑:', leaveAutoBlockEnabled);
        } catch (e) {
            console.log('[SSBY] 读取leaveAutoBlockEnabled失败:', e);
        }
        let autoBlockList = [];
        try {
            const savedAutoBlock = localStorage.getItem(AUTO_BLOCK_LIST_KEY);
            if (savedAutoBlock) {
                const arr = JSON.parse(savedAutoBlock);
                if (Array.isArray(arr)) {
                    for (let i = 0; i < arr.length && autoBlockList.length < AUTO_BLOCK_CAPACITY; i++) {
                        const id = arr[i] == null ? '' : String(arr[i]).trim();
                        if (id && autoBlockList.indexOf(id) < 0) autoBlockList.push(id);
                    }
                }
            }
            console.log('[SSBY] 自动拉黑列表已加载:', autoBlockList.length);
        } catch (e) {
            autoBlockList = [];
            console.log('[SSBY] 读取自动拉黑列表失败:', e);
        }
        // 刚自动拉黑的当前会话：仅当前 chatId 先放行，避免把正在看的人立即踢掉
        let autoBlockJustNowSession = null; // { userId, chatId }

        // ============ 运行统计 ============
        // 数据按自然日分开统计，历史数据永久累计；只存在本机 localStorage
        const STATS_KEY = 'ssby_stats_v1';
        const LONG_CHAT_MS = 3 * 60 * 1000; // 单次会话达到 3 分钟记为一次长聊
        let statsDomRound = 0;              // DOM 模式下当前匹配轮次，用于区分不同会话

        // 取当前会话的唯一标识：优先用接口会话ID，接口不可用时用 DOM 轮次兜底
        function getStatsSessionKey() {
            const session = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
            if (session && (session.chatId || session.userId)) {
                return 's:' + String(session.chatId || session.userId);
            }
            // 接口已启用但暂时没有会话（切换过渡期）：返回空，避免把等待期误算成新匹配
            if (SocketBridge.isActive && SocketBridge.isActive()) return null;
            return 'dom:' + statsDomRound;
        }

        const Stats = (function () {
            let data = null;
            let saveTimer = null;
            let runtimeTimer = null;
            let lastRunTick = 0;
            let saveTick = 0;
            const sessions = new Map(); // 当前页面内已统计的会话，避免同一次匹配重复计数

            function pad2(n) {
                return n < 10 ? '0' + n : String(n);
            }

            function dateKey(ts) {
                const d = new Date(ts || Date.now());
                return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
            }

            function emptyCounters() {
                return { matches: 0, female: 0, male: 0, longChat: 0 };
            }

            function normalizeCounters(raw) {
                const out = emptyCounters();
                if (!raw || typeof raw !== 'object') return out;
                ['matches', 'female', 'male', 'longChat'].forEach(function (key) {
                    const n = parseInt(raw[key], 10);
                    if (isFinite(n) && n > 0) out[key] = n;
                });
                return out;
            }

            function load() {
                let raw = null;
                try { raw = JSON.parse(localStorage.getItem(STATS_KEY) || 'null'); } catch (e) {}
                const ms = raw && raw.todayMs != null ? Number(raw.todayMs) : 0;
                const d = {
                    day: raw && raw.day ? String(raw.day) : dateKey(),
                    todayMs: isFinite(ms) && ms > 0 ? ms : 0,
                    today: normalizeCounters(raw && raw.today),
                    history: normalizeCounters(raw && raw.history)
                };
                // 跨天自动重置今日数据，历史数据保留
                if (d.day !== dateKey()) {
                    d.day = dateKey();
                    d.todayMs = 0;
                    d.today = emptyCounters();
                }
                return d;
            }

            function ensureDay() {
                const key = dateKey();
                if (data.day === key) return;
                data.day = key;
                data.todayMs = 0;
                data.today = emptyCounters();
            }

            function saveNow() {
                if (!data) return;
                ensureDay();
                try {
                    localStorage.setItem(STATS_KEY, JSON.stringify({
                        day: data.day,
                        todayMs: Math.round(data.todayMs),
                        today: data.today,
                        history: data.history
                    }));
                } catch (e) {
                    console.log('[SSBY] 保存统计数据失败:', e);
                }
            }

            function scheduleSave() {
                if (saveTimer) return;
                saveTimer = setTimeout(function () {
                    saveTimer = null;
                    saveNow();
                }, 400);
            }

            function addCounter(name, delta) {
                ['today', 'history'].forEach(function (scope) {
                    const next = (data[scope][name] || 0) + delta;
                    data[scope][name] = next > 0 ? next : 0;
                });
            }

            function normalizeGender(gender) {
                if (!gender) return null;
                const s = String(gender);
                const lower = s.toLowerCase();
                if (s.indexOf('男') >= 0 || lower === 'male' || lower === 'man') return 'male';
                if (s.indexOf('女') >= 0 || lower === 'female' || lower === 'woman') return 'female';
                return null;
            }

            // 记录一次匹配；同一会话多次上报只会更新性别，不会重复计数
            function recordSession(key, gender, startedAt) {
                if (!key) return;
                ensureDay();
                let rec = sessions.get(key);
                if (!rec) {
                    rec = {
                        gender: null,
                        longChat: false,
                        firstSeenAt: startedAt || Date.now(),
                        counted: true
                    };
                    sessions.set(key, rec);
                    addCounter('matches', 1);
                }
                const g = normalizeGender(gender);
                if (g && rec.gender !== g) {
                    // counted=false 表示该会话在清空统计前就已存在，只更新记录，不再补计数字
                    if (rec.counted) {
                        if (rec.gender) addCounter(rec.gender, -1);
                        addCounter(g, 1);
                    }
                    rec.gender = g;
                }
                scheduleSave();
                checkLongChat(key);
            }

            // 持续时长达到阈值后，把该会话记为长聊（同一会话只记一次）
            function checkLongChat(key) {
                if (!key) return;
                ensureDay();
                const rec = sessions.get(key);
                if (!rec || rec.longChat || !rec.counted) return;
                if (Date.now() - rec.firstSeenAt < LONG_CHAT_MS) return;
                rec.longChat = true;
                addCounter('longChat', 1);
                scheduleSave();
            }

            // 清空今日和历史统计；清空时正在进行的会话不计入新数据
            function clearAll() {
                ensureDay();
                data.todayMs = 0;
                data.today = emptyCounters();
                data.history = emptyCounters();
                const currentKey = getStatsSessionKey();
                const hasCurrentSession = !!currentKey && sessions.has(currentKey);
                sessions.clear();
                // 正在进行的会话只保留占位，不再计入清空后的新数据
                if (hasCurrentSession) {
                    sessions.set(currentKey, {
                        gender: null,
                        longChat: false,
                        firstSeenAt: Date.now(),
                        counted: false
                    });
                }
                if (runtimeTimer) lastRunTick = Date.now();
                saveNow();
            }

            // 把上次结算点到现在的运行时长并入今日累计
            function flushRuntime() {
                if (!runtimeTimer) return;
                const now = Date.now();
                if (now > lastRunTick) {
                    ensureDay();
                    data.todayMs += now - lastRunTick;
                }
                lastRunTick = now;
            }

            function startRuntime() {
                if (runtimeTimer) return;
                ensureDay();
                lastRunTick = Date.now();
                saveTick = 0;
                runtimeTimer = setInterval(function () {
                    flushRuntime();
                    saveTick++;
                    if (saveTick >= 5) {
                        saveTick = 0;
                        saveNow();
                    }
                }, 1000);
            }

            function stopRuntime() {
                if (!runtimeTimer) return;
                flushRuntime();
                clearInterval(runtimeTimer);
                runtimeTimer = null;
                saveNow();
            }

            function getSnapshot() {
                ensureDay();
                let extra = 0;
                if (runtimeTimer) extra = Math.max(0, Date.now() - lastRunTick);
                const today = {
                    matches: data.today.matches,
                    female: data.today.female,
                    male: data.today.male,
                    longChat: data.today.longChat
                };
                const history = {
                    matches: data.history.matches,
                    female: data.history.female,
                    male: data.history.male,
                    longChat: data.history.longChat
                };
                const known = today.female + today.male;
                const rate = known > 0 ? Math.round(today.female / known * 1000) / 10 : null;
                return {
                    runtimeMs: data.todayMs + extra,
                    today: today,
                    history: history,
                    knownGender: known,
                    femaleRate: rate,
                    dateLabel: '今日 · ' + (function () {
                        const d = new Date();
                        return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
                    })()
                };
            }

            function formatDuration(ms) {
                const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
                const h = Math.floor(total / 3600);
                const m = Math.floor((total % 3600) / 60);
                const s = total % 60;
                return pad2(h) + ':' + pad2(m) + ':' + pad2(s);
            }

            data = load();

            // 页面隐藏 / 关闭时结算一次，避免最后几秒运行时间丢失
            window.addEventListener('pagehide', function () {
                checkLongChat(getStatsSessionKey());
                flushRuntime();
                saveNow();
            });
            document.addEventListener('visibilitychange', function () {
                if (document.visibilityState === 'hidden') {
                    checkLongChat(getStatsSessionKey());
                    flushRuntime();
                    saveNow();
                }
            });

            return {
                recordSession: recordSession,
                checkLongChat: checkLongChat,
                clearAll: clearAll,
                startRuntime: startRuntime,
                stopRuntime: stopRuntime,
                flushRuntime: flushRuntime,
                saveNow: saveNow,
                getSnapshot: getSnapshot,
                formatDuration: formatDuration
            };
        })();

        const switchBtn = document.createElement('div');
        switchBtn.className = 'at-menu-item';
        switchBtn.title = '开关';
        switchBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M12 2v10" stroke="#888" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="14" r="7" fill="none" stroke="#888" stroke-width="2"/></svg>';
        const settingBtn = document.createElement('div');
        settingBtn.className = 'at-menu-item';
        settingBtn.title = '设置';
        settingBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" stroke="#888" stroke-width="2" fill="none"/><g stroke="#888" stroke-width="2" fill="none"><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M4.93 19.07l1.41-1.41"/><path d="M17.66 6.34l1.41-1.41"/></g></svg>';
        // 会员按钮
        const vipBtn = document.createElement('div');
        vipBtn.className = 'at-menu-item';
        vipBtn.title = '购买会员';
        // 礼物/皇冠图标
        vipBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M12 2l2.09 6.26L20 9.27l-5 3.64L16.18 20 12 16.77 7.82 20l1.18-7.09-5-3.64 5.91-.99z" fill="none" stroke="#888" stroke-width="2"/></svg>';
        // 统计按钮（倒数第二个图标）
        const statsBtn = document.createElement('div');
        statsBtn.className = 'at-menu-item';
        statsBtn.title = '运行统计';
        statsBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><g stroke="#888" stroke-width="2" stroke-linecap="round" fill="none"><path d="M4 20h16"/><path d="M6 16v-4"/><path d="M11 16V7"/><path d="M16 16v-6"/><path d="M21 16V4"/></g></svg>';
        // 拉黑按钮（最后一个图标）
        const blockBtn = document.createElement('div');
        blockBtn.className = 'at-menu-item';
        blockBtn.title = '拉黑对方';
        blockBtn.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" stroke="#888" stroke-width="2" fill="none"/><path d="M5.6 5.6l12.8 12.8" stroke="#888" stroke-width="2" stroke-linecap="round"/></svg>';

        function updateBreath(state) {
            mainBtn.classList.remove('breath', 'green-breath');
            innerDot.classList.remove('breath', 'green-breath');
            switchBtn.classList.remove('breath', 'green-breath');
            if (isOn) {
                if (state === 'blue') {
                    mainBtn.classList.add('breath');
                    innerDot.classList.add('breath');
                    switchBtn.classList.add('breath');
                } else {
                    mainBtn.classList.add('green-breath');
                    innerDot.classList.add('green-breath');
                    switchBtn.classList.add('green-breath');
                }
            }
        }

        // 切换开关
        switchBtn.onclick = function() {
            console.log('[SSBY] 开关按钮被点击，当前状态:', isOn);
            isOn = !isOn;
            console.log('[SSBY] 切换后状态:', isOn);
            if (isOn && !timer) {
                console.log('[SSBY] 启动自动聊天循环');
                Stats.startRuntime(); // 开始累计今日运行时间
                state = 'blue';
                currentLoopInterval = FAST_LOOP_INTERVAL; // 与实际定时器保持一致，避免降频判断失效
                partnerMessageCount = 0;  // 重新开始统计本轮数据
                partnerActivityCount = 0;
                secondReplySent = false;
                secondReplySending = false;
                lastDomPartnerBubbleCount = -1;
                autoChatLoop();
                timer = setInterval(autoChatLoop, 1000);
                updateBreath(state);
            } else {
                console.log('[SSBY] 停止自动聊天循环');
                Stats.checkLongChat(getStatsSessionKey()); // 停止前结算当前会话的长聊状态
                Stats.stopRuntime(); // 结算并保存今日运行时间
                // 停止循环
                if (timer) {
                    state = 'blue';
                    clearInterval(timer);
                    timer = null;
                }
                if (greenTimer) {
                    clearTimeout(greenTimer);
                    greenTimer = null;
                }
                clearSilentTimer(); // 关脚本时一并停掉"不说话跳过"计时，避免残留触发离开
                updateBreath('blue');
                SocketBridge.reset();
            }
        };

        // 设置面板弹窗
        function showSettingModal() {
            if (document.querySelector('.at-modal-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-modal-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal at-settings-modal';

            // 编辑期间只改草稿，关闭时统一保存
            const drafts = {};
            DIALOGUE_TABS.forEach(function (tab) {
                drafts[tab.key] = (dialogueLists[tab.key] || tab.defaults).slice();
            });
            let activeDialogueIndex = 0;

            // 转义 HTML，避免话术里的 < > & " 破坏弹窗结构
            function escapeHtml(str) {
                return String(str).replace(/[&<>"']/g, function (c) {
                    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
                });
            }

            function buildGreetingListHTML() {
                const tab = DIALOGUE_TABS[activeDialogueIndex];
                const list = drafts[tab.key] || [];
                if (!list.length) {
                    return '<div class="at-greeting-empty">还没有话术，点下方添加一条</div>';
                }
                let html = '';
                list.forEach(function (item, index) {
                    html += `
                        <div class="at-greeting-item" data-index="${index}">
                            <span class="at-greeting-drag">⋮⋮</span>
                            <input class="at-greeting-text" type="text" value="${escapeHtml(item)}" maxlength="20" />
                            <span class="at-greeting-delete" data-index="${index}">删除</span>
                        </div>`;
                });
                return html;
            }

            modal.innerHTML = `
                <div class="at-modal-close" title="关闭">&times;</div>
                <div class="at-modal-title">设置</div>
                <div class="at-settings-section at-dialogue-section" id="atDialogueSection">
                    <div class="at-dialogue-tabs">
                        <button type="button" class="at-dialogue-arrow" id="atDialoguePrev" title="上一页">‹</button>
                        <div class="at-dialogue-heading">
                            <div class="at-dialogue-title" id="atDialogueTitle">打招呼问候语</div>
                            <div class="at-dialogue-page" id="atDialoguePage">1 / 4</div>
                        </div>
                        <button type="button" class="at-dialogue-arrow" id="atDialogueNext" title="下一页">›</button>
                    </div>
                    <div class="at-settings-section-desc at-dialogue-desc" id="atDialogueDesc">匹配到女生后，随机发送一条作为开场白</div>
                    <div class="at-greeting-list" id="atGreetingList"></div>
                    <div class="at-greeting-add-btn" id="atGreetingAddBtn">
                        <span>+</span><span>添加一条</span>
                    </div>
                    <div class="at-greeting-tip">
                        <span>💡</span><span>最多 6 条，左右切换可设置不同类型的话术</span>
                    </div>
                </div>
                <div class="at-auto-leave-switch">
                    <span class="at-auto-leave-switch-label">离开继续刷：</span>
                    <div id="autoLeaveToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                </div>
                <div class="at-auto-leave-switch">
                    <span class="at-auto-leave-switch-label">跳过不说话：</span>
                    <div class="at-silent-controls">
                        <input id="skipSilentTimeout" class="at-silent-timeout-input" type="number" min="3" max="120" step="1" inputmode="numeric" value="${skipSilentTimeoutSec}" />
                        <span class="at-silent-unit">秒</span>
                        <div id="skipSilentToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                    </div>
                </div>
                <div class="at-auto-leave-switch">
                    <span class="at-auto-leave-switch-label">匹配男生：</span>
                    <div id="matchMaleToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                </div>
                <div class="at-more-settings">
                    <div class="at-more-header" id="atMoreHeader">
                        <span>更多设置</span>
                        <span class="at-more-chevron">›</span>
                    </div>
                    <div class="at-more-body" id="atMoreBody" style="display: none;">
                        <div class="at-auto-leave-switch">
                            <span class="at-auto-leave-switch-label">第二句回复：</span>
                            <div id="secondReplyToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                        </div>
                        <div class="at-auto-leave-switch">
                            <span class="at-auto-leave-switch-label">网络不稳定兼容模式：</span>
                            <div id="netCompatToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                        </div>
                        <div class="at-auto-leave-switch">
                            <span class="at-auto-leave-switch-label">离开即拉黑：</span>
                            <div id="leaveAutoBlockToggle" class="at-auto-leave-switch-toggle" role="switch" tabindex="0" aria-checked="false"></div>
                        </div>
                        <div class="at-auto-leave-switch">
                            <span class="at-auto-leave-switch-label">重置自动拉黑：</span>
                            <button class="at-block-reset-btn" id="atResetAutoBlockBtn">清空（${autoBlockList.length}/${AUTO_BLOCK_CAPACITY}）</button>
                        </div>
                        <div class="at-auto-leave-switch">
                            <span class="at-auto-leave-switch-label">重置黑名单：</span>
                            <button class="at-block-reset-btn" id="atResetBlockBtn">清空（${blockList.length}）</button>
                        </div>
                    </div>
                </div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);

            function renderDialogueTab() {
                const tab = DIALOGUE_TABS[activeDialogueIndex];
                modal.querySelector('#atDialogueTitle').textContent = tab.title;
                modal.querySelector('#atDialogueDesc').textContent = tab.desc;
                modal.querySelector('#atDialoguePage').textContent = (activeDialogueIndex + 1) + ' / ' + DIALOGUE_TABS.length;
                modal.querySelector('#atGreetingList').innerHTML = buildGreetingListHTML();
                bindGreetingEvents();
            }

            function bindGreetingEvents() {
                const tab = DIALOGUE_TABS[activeDialogueIndex];
                const list = drafts[tab.key] || [];
                modal.querySelectorAll('.at-greeting-delete').forEach(function (btn) {
                    btn.onclick = function () {
                        const idx = parseInt(this.dataset.index, 10);
                        list.splice(idx, 1);
                        renderDialogueTab();
                    };
                });
                modal.querySelectorAll('.at-greeting-text').forEach(function (input) {
                    input.oninput = function () {
                        const item = this.closest('.at-greeting-item');
                        const idx = parseInt(item.dataset.index, 10);
                        list[idx] = this.value;
                    };
                });
            }

            function switchDialogue(delta) {
                activeDialogueIndex = (activeDialogueIndex + delta + DIALOGUE_TABS.length) % DIALOGUE_TABS.length;
                renderDialogueTab();
            }

            modal.querySelector('#atDialoguePrev').onclick = function () { switchDialogue(-1); };
            modal.querySelector('#atDialogueNext').onclick = function () { switchDialogue(1); };
            modal.querySelector('#atGreetingAddBtn').onclick = function () {
                const tab = DIALOGUE_TABS[activeDialogueIndex];
                const list = drafts[tab.key] || (drafts[tab.key] = []);
                if (list.length >= 6) return;
                list.push('');
                renderDialogueTab();
                const inputs = modal.querySelectorAll('.at-greeting-text');
                if (inputs.length) inputs[inputs.length - 1].focus();
            };

            // 移动端左右滑动切换页签
            (function bindDialogueSwipe() {
                const section = modal.querySelector('#atDialogueSection');
                let startX = 0, startY = 0;
                section.addEventListener('touchstart', function (e) {
                    if (e.touches.length !== 1) return;
                    startX = e.touches[0].clientX;
                    startY = e.touches[0].clientY;
                }, { passive: true });
                section.addEventListener('touchend', function (e) {
                    if (e.target && e.target.closest && e.target.closest('input, button, .at-greeting-delete')) return;
                    if (!e.changedTouches || e.changedTouches.length !== 1) return;
                    const dx = e.changedTouches[0].clientX - startX;
                    const dy = e.changedTouches[0].clientY - startY;
                    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                        switchDialogue(dx < 0 ? 1 : -1);
                    }
                }, { passive: true });
            })();

            renderDialogueTab();

            const moreHeader = modal.querySelector('#atMoreHeader');
            const moreBody = modal.querySelector('#atMoreBody');
            moreHeader.onclick = function () {
                const open = !moreHeader.classList.contains('open');
                moreHeader.classList.toggle('open', open);
                moreBody.style.display = open ? 'block' : 'none';
            };

            function bindToggle(element, value, onChange) {
                if (!element) return;
                element.classList.toggle('active', !!value);
                element.setAttribute('aria-checked', value ? 'true' : 'false');
                element.addEventListener('click', function () {
                    const next = !element.classList.contains('active');
                    element.classList.toggle('active', next);
                    element.setAttribute('aria-checked', next ? 'true' : 'false');
                    onChange(next);
                });
            }

            bindToggle(modal.querySelector('#autoLeaveToggle'), autoLeaveEnabled, function (next) {
                autoLeaveEnabled = next;
                try { localStorage.setItem('autoLeaveEnabled', next ? 'true' : 'false'); } catch (e) {}
                console.log('[SSBY] 离开继续刷已切换:', next);
            });

            bindToggle(modal.querySelector('#matchMaleToggle'), matchMaleEnabled, function (next) {
                matchMaleEnabled = next;
                try { localStorage.setItem('matchMaleEnabled', next ? 'true' : 'false'); } catch (e) {}
                console.log('[SSBY] 匹配男生已切换:', next);
                showToast(next ? '已开启：男女都正常聊天' : '已关闭：碰到男生直接跳过');
            });

            const silentToggle = modal.querySelector('#skipSilentToggle');
            const silentInput = modal.querySelector('#skipSilentTimeout');
            bindToggle(silentToggle, skipSilentEnabled, function (next) {
                skipSilentEnabled = next;
                try { localStorage.setItem('skipSilentEnabled', next ? 'true' : 'false'); } catch (e) {}
                console.log('[SSBY] 跳过不说话已切换:', next);
                showToast(next ? '已开启：超时无回应将跳过' : '已关闭跳过不说话');
                if (!next) clearSilentTimer();
            });
            if (silentInput) {
                silentInput.addEventListener('change', function () {
                    let sec = parseInt(silentInput.value, 10);
                    if (!(sec >= 3)) sec = 3;
                    if (sec > 120) sec = 120;
                    silentInput.value = sec;
                    skipSilentTimeoutSec = sec;
                    try { localStorage.setItem('skipSilentTimeout', String(sec)); } catch (e) {}
                    console.log('[SSBY] 不说话超时时间已保存:', sec, '秒');
                });
            }

            const netToggle = modal.querySelector('#netCompatToggle');
            bindToggle(netToggle, netCompatEnabled, function (next) {
                netCompatEnabled = next;
                try { localStorage.setItem('netCompatEnabled', next ? 'true' : 'false'); } catch (e) {}
                console.log('[SSBY] 网络不稳定兼容模式已切换:', next);
                showToast(next ? '已开启兼容模式' : '已关闭兼容模式');
            });

            const secondReplyToggle = modal.querySelector('#secondReplyToggle');
            bindToggle(secondReplyToggle, secondReplyEnabled, function (next) {
                secondReplyEnabled = next;
                try { localStorage.setItem('secondReplyEnabled', next ? 'true' : 'false'); } catch (e) {}
                console.log('[SSBY] 第二句回复已切换:', next);
                showToast(next ? '已开启：对方说话后补第二句' : '已关闭第二句回复');
            });

            const leaveAutoBlockToggle = modal.querySelector('#leaveAutoBlockToggle');
            bindToggle(leaveAutoBlockToggle, leaveAutoBlockEnabled, function (next) {
                leaveAutoBlockEnabled = next;
                try { localStorage.setItem('leaveAutoBlockEnabled', next ? 'true' : 'false'); } catch (e) {}
                if (!next) autoBlockJustNowSession = null;
                console.log('[SSBY] 离开即拉黑已切换:', next);
                showToast(next ? '已开启：离开后自动拉黑' : '已关闭离开即拉黑');
            });

            const resetAutoBlockBtn = modal.querySelector('#atResetAutoBlockBtn');
            if (resetAutoBlockBtn) {
                resetAutoBlockBtn.onclick = function () {
                    showResetAutoBlockConfirm();
                };
            }

            const resetBlockBtn = modal.querySelector('#atResetBlockBtn');
            if (resetBlockBtn) {
                resetBlockBtn.onclick = function () {
                    showResetBlockConfirm();
                };
            }

            // 关闭面板时统一保存四个话术列表
            function saveDialogueAndClose() {
                DIALOGUE_TABS.forEach(function (tab) {
                    const list = normalizeDialogueList(drafts[tab.key], tab.defaults);
                    dialogueLists[tab.key] = list;
                    try { localStorage.setItem(tab.storage, JSON.stringify(list)); } catch (e) {}
                });
                if (currentGreeting && dialogueLists.femaleOpening.indexOf(currentGreeting) < 0) currentGreeting = '';
                if (currentMaleGreeting && dialogueLists.maleOpening.indexOf(currentMaleGreeting) < 0) currentMaleGreeting = '';
                console.log('[SSBY] 话术已保存:', dialogueLists);
                mask.remove();
            }

            modal.querySelector('.at-modal-close').onclick = saveDialogueAndClose;
            mask.onclick = function (e) { if (e.target === mask) saveDialogueAndClose(); };
        }
        settingBtn.onclick = showSettingModal;

        // 会员宣传面板弹窗
        function showVipModal() {
            if (document.querySelector('.at-modal-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-modal-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal';
            modal.innerHTML = `
                <div class="at-modal-close" title="关闭">&times;</div>
                <div class="at-modal-title">购买<span class="at-vip-modal-title-copy">会员</span></div>
                <div class="at-vip-modal-qr">
                    <img id="at-vip-qr-img" src="https://gpt-api.qnaivety.com/qrcode_for_gh_748844eb9ce6_258.jpg" alt="公众号二维码" />
                    <button class="at-vip-modal-btn" id="at-vip-save-btn">保存二维码</button>
                </div>
                <div class="at-vip-modal-tip">关注“<span class="at-vip-copy">桃趣乐友</span>”购买<span class="at-vip-modal-title-copy">大客户会员</span></div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);
            // 关闭事件
            modal.querySelector('.at-modal-close').onclick = () => mask.remove();
            mask.onclick = e => { if (e.target === mask) mask.remove(); };
            // 保存二维码
            modal.querySelector('#at-vip-save-btn').onclick = function() {
                const img = modal.querySelector('#at-vip-qr-img');
                // 兼容移动端和PC端保存
                if (window.navigator.userAgent.toLowerCase().includes('mobile')) {
                    // 移动端直接新开图片，长按可保存
                    window.open(img.src, '_blank');
                } else {
                    const a = document.createElement('a');
                    a.href = img.src;
                    a.download = '桃趣乐友-会员二维码.png';
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                }
            };
            // 点击二维码图片大图预览
            const qrImg = modal.querySelector('#at-vip-qr-img');
            qrImg.onclick = function() {
                if (document.querySelector('.at-vip-img-preview-mask')) return;
                const previewMask = document.createElement('div');
                previewMask.className = 'at-vip-img-preview-mask';
                const previewImg = document.createElement('img');
                previewImg.className = 'at-vip-img-preview';
                previewImg.src = qrImg.src;
                previewMask.appendChild(previewImg);
                document.body.appendChild(previewMask);
                previewMask.onclick = () => previewMask.remove();
                // 长按保存（移动端）
                let pressTimer = null;
                previewImg.addEventListener('touchstart', function(e) {
                    pressTimer = setTimeout(() => {
                        window.open(previewImg.src, '_blank');
                    }, 600);
                });
                previewImg.addEventListener('touchend', function(e) {
                    clearTimeout(pressTimer);
                });
            };
            // 长按二维码图片保存（移动端）
            let pressTimer = null;
            qrImg.addEventListener('touchstart', function(e) {
                pressTimer = setTimeout(() => {
                    window.open(qrImg.src, '_blank');
                }, 600);
            });
            qrImg.addEventListener('touchend', function(e) {
                clearTimeout(pressTimer);
            });
            // 复制“桃趣乐友”到剪贴板
            function copyTQLY() {
                const text = '桃趣乐友';
                if (navigator.clipboard && window.isSecureContext) {
                    navigator.clipboard.writeText(text).then(function() {
                        showCopyTip('桃趣乐友，已复制');
                    }, function() {
                        fallbackCopyTextToClipboard(text);
                    });
                } else {
                    fallbackCopyTextToClipboard(text);
                }
            }
            function fallbackCopyTextToClipboard(text) {
                const input = document.createElement('input');
                input.value = text;
                document.body.appendChild(input);
                input.select();
                try {
                    document.execCommand('copy');
                    showCopyTip('桃趣乐友，已复制');
                } catch (err) {
                    showCopyTip('复制失败，请手动复制');
                }
                document.body.removeChild(input);
            }
            function showCopyTip(msg) {
                let tip = document.createElement('div');
                tip.textContent = msg;
                tip.style.position = 'fixed';
                tip.style.left = '50%';
                tip.style.top = '40%';
                tip.style.transform = 'translate(-50%, -50%)';
                tip.style.background = 'rgba(34,34,34,0.92)';
                tip.style.color = '#fff';
                tip.style.padding = '10px 22px';
                tip.style.borderRadius = '10px';
                tip.style.fontSize = '16px';
                tip.style.zIndex = 1000002;
                tip.style.boxShadow = '0 2px 12px rgba(0,0,0,0.18)';
                document.body.appendChild(tip);
                setTimeout(() => { tip.remove(); }, 1200);
            }
            modal.querySelectorAll('.at-vip-copy, .at-vip-modal-title-copy').forEach(function (el) {
                el.onclick = copyTQLY;
            });
        }
        vipBtn.onclick = showVipModal;

        // 运行统计面板弹窗
        function showStatsModal() {
            if (document.querySelector('.at-modal-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-modal-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal at-stats-modal';
            modal.innerHTML = `
                <div class="at-modal-close" title="关闭">&times;</div>
                <div class="at-stats-hero">
                    <div class="at-stats-hero-title">运行统计</div>
                    <div class="at-stats-hero-sub" id="atStatsDate">今日</div>
                    <div class="at-stats-clock">
                        <div class="at-stats-clock-icon">⏱</div>
                        <div>
                            <div class="at-stats-clock-value" id="atStatsRuntime">00:00:00</div>
                            <div class="at-stats-clock-label">今日脚本累计运行时间</div>
                        </div>
                    </div>
                </div>
                <div class="at-stats-body">
                    <div class="at-stats-grid">
                        <div class="at-stats-card">
                            <div class="at-stats-card-head"><span class="at-stats-dot blue"></span>总匹配次数</div>
                            <div class="at-stats-card-values">
                                <span class="at-stats-card-today-label">今日</span>
                                <span class="at-stats-card-today" id="atStatsMatchesToday">0</span>
                                <span class="at-stats-card-unit">次</span>
                            </div>
                            <div class="at-stats-card-history">历史 <b id="atStatsMatchesHistory">0</b> 次</div>
                        </div>
                        <div class="at-stats-card">
                            <div class="at-stats-card-head"><span class="at-stats-dot pink"></span>女生人数</div>
                            <div class="at-stats-card-values">
                                <span class="at-stats-card-today-label">今日</span>
                                <span class="at-stats-card-today" id="atStatsFemaleToday">0</span>
                                <span class="at-stats-card-unit">人</span>
                            </div>
                            <div class="at-stats-card-history">历史 <b id="atStatsFemaleHistory">0</b> 人</div>
                        </div>
                        <div class="at-stats-card">
                            <div class="at-stats-card-head"><span class="at-stats-dot purple"></span>长聊人数</div>
                            <div class="at-stats-card-values">
                                <span class="at-stats-card-today-label">今日</span>
                                <span class="at-stats-card-today" id="atStatsLongToday">0</span>
                                <span class="at-stats-card-unit">人</span>
                            </div>
                            <div class="at-stats-card-history">历史 <b id="atStatsLongHistory">0</b> 人</div>
                        </div>
                        <div class="at-stats-card">
                            <div class="at-stats-card-head"><span class="at-stats-dot cyan"></span>男生人数</div>
                            <div class="at-stats-card-values">
                                <span class="at-stats-card-today-label">今日</span>
                                <span class="at-stats-card-today" id="atStatsMaleToday">0</span>
                                <span class="at-stats-card-unit">人</span>
                            </div>
                            <div class="at-stats-card-history">历史 <b id="atStatsMaleHistory">0</b> 人</div>
                        </div>
                    </div>
                    <div class="at-stats-rate">
                        <div class="at-stats-rate-head">
                            <div>
                                <div class="at-stats-rate-title">今日女生概率</div>
                                <div class="at-stats-rate-sub" id="atStatsRateMeta">今日暂无已知性别数据</div>
                            </div>
                            <div class="at-stats-rate-value" id="atStatsRate">--</div>
                        </div>
                        <div class="at-stats-rate-bar">
                            <div class="at-stats-rate-fill" id="atStatsRateFill"></div>
                        </div>
                    </div>
                    <div class="at-stats-tip">长聊口径：单次聊天 ≥ 3 分钟<br>运行时间按开关开启时长累计 · 数据仅保存在本机</div>
                    <div class="at-stats-actions">
                        <button class="at-stats-clear-btn" id="atStatsClearBtn">清空统计</button>
                    </div>
                </div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);

            const dateEl = modal.querySelector('#atStatsDate');
            const runtimeEl = modal.querySelector('#atStatsRuntime');
            const rateEl = modal.querySelector('#atStatsRate');
            const rateMetaEl = modal.querySelector('#atStatsRateMeta');
            const rateFillEl = modal.querySelector('#atStatsRateFill');

            // 同步今日/历史两个数字
            function setPair(todayId, historyId, today, history) {
                const todayEl = modal.querySelector('#' + todayId);
                const historyEl = modal.querySelector('#' + historyId);
                if (todayEl) todayEl.textContent = String(today);
                if (historyEl) historyEl.textContent = String(history);
            }

            function render(animate) {
                const s = Stats.getSnapshot();
                dateEl.textContent = s.dateLabel;
                runtimeEl.textContent = Stats.formatDuration(s.runtimeMs);
                setPair('atStatsMatchesToday', 'atStatsMatchesHistory', s.today.matches, s.history.matches);
                setPair('atStatsFemaleToday', 'atStatsFemaleHistory', s.today.female, s.history.female);
                setPair('atStatsLongToday', 'atStatsLongHistory', s.today.longChat, s.history.longChat);
                setPair('atStatsMaleToday', 'atStatsMaleHistory', s.today.male, s.history.male);

                if (s.femaleRate == null) {
                    rateEl.textContent = '--';
                    rateMetaEl.textContent = '今日暂无已知性别数据';
                    rateFillEl.style.width = '0%';
                } else {
                    rateEl.textContent = s.femaleRate.toFixed(1) + '%';
                    rateMetaEl.textContent = '女生 ' + s.today.female + ' / 已知性别 ' + s.knownGender + ' 人';
                    const width = Math.max(0, Math.min(100, s.femaleRate)) + '%';
                    if (animate) {
                        rateFillEl.style.width = '0%';
                        requestAnimationFrame(function () {
                            requestAnimationFrame(function () { rateFillEl.style.width = width; });
                        });
                    } else {
                        rateFillEl.style.width = width;
                    }
                }
            }

            let renderTimer = null;
            function closeStatsModal() {
                if (renderTimer) {
                    clearInterval(renderTimer);
                    renderTimer = null;
                }
                mask.remove();
            }

            // 清空统计二次确认
            function showStatsClearConfirm() {
                if (document.querySelector('.at-stats-confirm-mask')) return;
                const confirmMask = document.createElement('div');
                confirmMask.className = 'at-confirm-mask at-stats-confirm-mask';
                const confirmModal = document.createElement('div');
                confirmModal.className = 'at-modal at-stats-confirm-modal';
                confirmModal.innerHTML = `
                    <div class="at-modal-title">清空统计</div>
                    <div class="at-modal-content">确定要清空统计数据吗？今日和历史统计都会归零，清空后无法恢复。<br><br>黑名单数据不受影响。</div>
                    <div class="at-modal-footer">
                        <button class="at-modal-btn at-modal-btn-cancel" id="atStatsClearCancelBtn">取消</button>
                        <button class="at-modal-btn at-modal-btn-danger" id="atStatsClearOkBtn">确认清空</button>
                    </div>
                `;
                confirmMask.appendChild(confirmModal);
                document.body.appendChild(confirmMask);
                confirmMask.onclick = function (e) { if (e.target === confirmMask) confirmMask.remove(); };
                confirmModal.querySelector('#atStatsClearCancelBtn').onclick = function () {
                    confirmMask.remove();
                };
                confirmModal.querySelector('#atStatsClearOkBtn').onclick = function () {
                    Stats.clearAll();
                    confirmMask.remove();
                    render(false);
                    console.log('[SSBY] 统计数据已清空');
                    showToast('统计数据已清空');
                };
            }

            modal.querySelector('.at-modal-close').onclick = closeStatsModal;
            mask.onclick = function (e) { if (e.target === mask) closeStatsModal(); };
            const clearStatsBtn = modal.querySelector('#atStatsClearBtn');
            if (clearStatsBtn) clearStatsBtn.onclick = showStatsClearConfirm;

            render(true);
            // 打开期间每秒刷新，运行时间会实时走动
            renderTimer = setInterval(function () {
                if (!document.body.contains(mask)) {
                    if (renderTimer) {
                        clearInterval(renderTimer);
                        renderTimer = null;
                    }
                    return;
                }
                render(false);
            }, 1000);
        }
        statsBtn.onclick = showStatsModal;

        // 一次性输入问候语
        function typeGreeting(element, text, callback) {
            console.log('[SSBY] typeGreeting 开始，文本:', text);
            if (!element) {
                console.log('[SSBY] typeGreeting: 元素不存在');
                if (callback) callback();
                return;
            }
            element.value = text;
            element.focus();
            // 触发input事件，让uni-app更新
            const inputEvent = new Event('input', { bubbles: true });
            element.dispatchEvent(inputEvent);
            console.log('[SSBY] typeGreeting 完成');
            if (callback) callback();
        }

        // 判断是否已经说过话（通过DOM检测）
        function hasSentMessage() {
            const messagesContainer = document.querySelector('.messages-container');
            if (!messagesContainer) {
                return false;
            }
            // 查找所有自己发送的消息（右对齐的消息）
            const selfMessages = messagesContainer.querySelectorAll('.self-message-bubble');
            const count = selfMessages.length;
            
            // 检测消息数量变化
            if (count !== lastSelfMessageCount) {
                console.log('[SSBY] 自己的消息数量变化:', lastSelfMessageCount, '->', count);
                lastSelfMessageCount = count;
            }
            
            return count > 0;
        }

        // 按性别取对应话术：女生用女生列表，男生用男生列表
        function getDialogueProfile(genderInfo) {
            const isMale = !!(genderInfo && String(genderInfo).indexOf('男生') >= 0);
            return {
                isMale: isMale,
                openingList: isMale ? dialogueLists.maleOpening : dialogueLists.femaleOpening,
                secondList: isMale ? dialogueLists.maleSecond : dialogueLists.femaleSecond
            };
        }

        function getOrPickOpening(profile) {
            if (profile.isMale) {
                if (!currentMaleGreeting) currentMaleGreeting = pickRandomLine(profile.openingList);
                return currentMaleGreeting;
            }
            if (!currentGreeting) currentGreeting = pickRandomLine(profile.openingList);
            return currentGreeting;
        }

        // 统一的发送消息方法：输入并点击发送，成功才回调 true
        function sendScriptMessage(text, callback) {
            const msgInput = getMsgInput();
            if (!text || !msgInput) {
                console.log('[SSBY] 发送中止：输入框或文本为空');
                if (callback) callback(false);
                return;
            }
            typeGreeting(msgInput, text, function () {
                if (msgInput.value !== text) {
                    if (callback) callback(false);
                    return;
                }
                const sendBtn = document.querySelector('.send-btn');
                if (!sendBtn) {
                    if (callback) callback(false);
                    return;
                }
                sendBtn.click();
                lastGreeted = true;
                if (callback) callback(true);
            });
        }

        // 第二句回复：对方开口后只发一次
        function maybeSendSecondReply(profile) {
            if (!secondReplyEnabled || secondReplySent || secondReplySending) return false;
            if (partnerMessageCount < 1) return false;
            if (!hasSentMessage()) return false;
            if (isPartnerLeft()) return false;
            const text = pickRandomLine(profile.secondList);
            if (!text) return false;
            secondReplySending = true;
            console.log('[SSBY] 发送第二句回复（' + (profile.isMale ? '男生' : '女生') + '）:', text);
            sendScriptMessage(text, function (sent) {
                secondReplySending = false;
                if (sent) secondReplySent = true;
            });
            return true;
        }

        // DOM 兜底：接口不可用时，从消息气泡数量判断对方是否开口
        function getPartnerBubbleCountFromDom() {
            const container = document.querySelector('.messages-container');
            if (!container) return 0;
            const nodes = container.querySelectorAll('[class*="message-bubble"]');
            let count = 0;
            for (let i = 0; i < nodes.length; i++) {
                const el = nodes[i];
                if (el.classList.contains('self-message-bubble')) continue;
                if (el.closest('.self-message-bubble')) continue;
                // 只统计最内层气泡，避免外层容器重复计数
                if (el.querySelector('[class*="message-bubble"]')) continue;
                count++;
            }
            return count;
        }

        function updatePartnerMessageCountFromDom() {
            if (SocketBridge.isActive && SocketBridge.isActive()) return;
            const count = getPartnerBubbleCountFromDom();
            // 首次调用只做基线，避免刷新页面后把历史消息当成新回复
            if (lastDomPartnerBubbleCount < 0) {
                lastDomPartnerBubbleCount = count;
                return;
            }
            if (count > lastDomPartnerBubbleCount) {
                const delta = count - lastDomPartnerBubbleCount;
                partnerMessageCount += delta;
                partnerActivityCount += delta;
                clearSilentTimer();
                console.log('[SSBY] DOM 检测到对方消息 +' + delta + '，累计:', partnerMessageCount);
            }
            lastDomPartnerBubbleCount = count;
        }

        // 呼吸灯变绿所需聊天时长（3 分 10 秒）
        const GREEN_DELAY_MS = 190000;

        // 重置呼吸灯为蓝色并清掉变绿定时器
        function resetGreenState() {
            if (greenTimer) {
                clearTimeout(greenTimer);
                greenTimer = null;
            }
            greenTimerSessionKey = '';
            greenTimerBasisAt = 0;
            greenFallbackStartAt = 0;
            if (state !== 'blue') {
                state = 'blue';
                updateBreath(state);
            }
        }

        // 启动/校正变绿计时：以当前会话开始时间为准，已聊够时长则立即变绿
        function startGreenTimer() {
            if (state === 'green') return;
            const session = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
            const sessionKey = session && session.chatId ? String(session.chatId) : '';
            let startAt;
            if (session && session.at) {
                startAt = session.at;
                greenFallbackStartAt = 0;
            } else {
                // 接口会话信息还没到时，用本轮固定的兜底起点，避免每次循环都重新计时
                if (!greenFallbackStartAt) greenFallbackStartAt = Date.now();
                startAt = greenFallbackStartAt;
            }
            // 同一会话、同一计时起点已经在计时，无需重复启动
            if (greenTimer && greenTimerSessionKey === sessionKey && greenTimerBasisAt === startAt) return;
            if (greenTimer) {
                clearTimeout(greenTimer);
                greenTimer = null;
            }
            greenTimerSessionKey = sessionKey;
            greenTimerBasisAt = startAt;
            const delay = Math.max(0, GREEN_DELAY_MS - (Date.now() - startAt));
            console.log('[SSBY] 启动变绿计时: ' + delay + 'ms 后变绿（会话=' + (sessionKey || '未知') +
                '，接口校正=' + (session && session.at ? '是' : '否') + '）');
            greenTimer = setTimeout(function () {
                greenTimer = null;
                const nowSession = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
                const nowKey = nowSession && nowSession.chatId ? String(nowSession.chatId) : '';
                if (greenTimerSessionKey && nowKey && nowKey !== greenTimerSessionKey) {
                    // 到点时已经换到新会话：按新会话的开始时间重新计时
                    console.log('[SSBY] 会话已切换，按新会话重新计算变绿时间');
                    greenTimerSessionKey = '';
                    greenTimerBasisAt = 0;
                    startGreenTimer();
                    return;
                }
                if (greenTimerSessionKey && !nowKey) {
                    console.log('[SSBY] 会话已结束，放弃本次变绿');
                    greenTimerSessionKey = '';
                    greenTimerBasisAt = 0;
                    return;
                }
                if (!greenTimerSessionKey && nowKey) {
                    // 启动时还没拿到会话信息，到点后接口已就绪：按真实会话时间重新计算
                    greenTimerBasisAt = 0;
                    startGreenTimer();
                    return;
                }
                greenTimerSessionKey = '';
                greenTimerBasisAt = 0;
                greenFallbackStartAt = 0;
                state = 'green';
                updateBreath(state);
            }, delay);
        }

        // 跳过不说话：开场白发出后开始计时，对方在超时时间内没说话就离开
        function startSilentTimer() {
            clearSilentTimer();
            if (!skipSilentEnabled) return;
            if (partnerActivityCount > 0) {
                console.log('[SSBY] 对方已有反馈，不启动超时跳过');
                return;
            }
            const session = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
            const sessionKey = session ? String(session.chatId || '') : '';
            const timeoutMs = Math.max(3, skipSilentTimeoutSec) * 1000;
            console.log('[SSBY] 启动不说话超时计时: ' + skipSilentTimeoutSec + 's（会话=' + (sessionKey || '未知') + '）');
            silentTimer = setTimeout(function () {
                silentTimer = null;
                if (!skipSilentEnabled) return;
                if (partnerActivityCount > 0) {
                    console.log('[SSBY] 对方已有反馈，取消超时跳过');
                    return;
                }
                // 会话已切换则本次超时作废
                const nowSession = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
                const nowKey = nowSession ? String(nowSession.chatId || '') : '';
                if (nowKey !== sessionKey) {
                    console.log('[SSBY] 会话已切换，取消超时跳过');
                    return;
                }
                console.log('[SSBY] 超时内对方未说话，跳过继续刷');
                leave();
                loopCount = 0;
            }, timeoutMs);
        }

        function clearSilentTimer() {
            if (silentTimer) {
                clearTimeout(silentTimer);
                silentTimer = null;
            }
        }

        // 打招呼
        function stay(profile) {
            console.log('[SSBY] stay() 函数被调用');

            // 打招呼前再拦一次，防止接口帧晚于 DOM 时给黑名单用户白发消息
            if (isPartnerBlocked()) {
                console.log('[SSBY] 打招呼前命中黑名单，跳过');
                leave();
                loopCount = 0;
                return;
            }

            // 检查是否已经说过话
            if (hasSentMessage()) {
                console.log('[SSBY] 已说过话，跳过');
                lastGreeted = true;
                return;
            }

            // 仅在首次时随机选择一条上场白，之后固定使用（避免每轮循环换一条）
            const opening = getOrPickOpening(profile);
            if (!opening) {
                console.log('[SSBY] 话术列表为空，跳过发送开场白');
                return;
            }
            console.log('[SSBY] 开始输入' + (profile.isMale ? '男生' : '女生') + '开场白:', opening);
            sendScriptMessage(opening, function (sent) {
                if (sent) {
                    startSilentTimer(); // 开场白已发出，开始"不说话就跳过"计时
                }
                startGreenTimer();
            });
        }

        // 重置本轮状态（离开时必须调用，否则问候语会一直沿用第一次随机到的那条）
        function resetRoundState() {
            clearSilentTimer();
            statsDomRound++; // DOM 模式下进入下一轮，统计时区分新会话
            lastGenderInfo = null;
            currentPartnerGender = '';
            SocketBridge.consumePartner(); // 清掉接口层缓存的搭档资料，避免下轮误读旧性别重复离开
            lastGreeted = false;
            lastSelfMessageCount = 0;
            partnerMessageCount = 0; // 新对话从零开始统计对方消息
            partnerActivityCount = 0; // 新对话从零开始统计对方反馈
            blockJustNowSession = null; // 会话已结束，之后遇到黑名单用户正常跳过
            autoBlockJustNowSession = null;
            currentGreeting = ''; // 重置开场白，下次重新随机选一条
            currentMaleGreeting = '';
            secondReplySent = false;
            secondReplySending = false;
            lastDomPartnerBubbleCount = -1;
        }

        // 离开
        function leave() {
            console.log('[SSBY] leave() 函数被调用');
            // 离开时加入自动拉黑（主动离开、超时跳过、对方离开后重刷都会走这里）
            autoBlockCurrentPartner();
            // 离开前先结算一次长聊，避免刚好卡在 3 分钟边界时漏记
            Stats.checkLongChat(getStatsSessionKey());
            // 兼容模式开启时只用 DOM 切换；否则优先用接口结束并重新匹配
            if (!netCompatEnabled && SocketBridge.isActive()) {
                const p = SocketBridge.takePartner();
                const chatId = p ? p.chatId : null;
                if (chatId && SocketBridge.endAndRematch()) {
                    console.log('[SSBY] 接口切换已发起，跳过 DOM 离开流程');
                    resetGreenState();
                    resetRoundState(); // 接口分支不会走 domLeave，这里必须单独重置
                    return;
                }
                console.log('[SSBY] 接口切换不可用，回退 DOM 离开流程');
            }
            SocketBridge.consumePartner();
            domLeave();
        }

        // 接口不可用时的纯 DOM 离开兜底
        function domLeave() {
            resetGreenState();

            adjustLoopSpeed(false);

            resetRoundState();

            // 尝试点击离开聊天按钮
            const clicked = clickLeaveChatButton();
            if (clicked) {
                console.log('[SSBY] 点击离开聊天按钮完成，等待2秒后点击重新匹配');
                // 延迟2秒后点击重新匹配按钮（等待广告加载）
                setTimeout(() => {
                    console.log('[SSBY] 开始查找重新匹配按钮');
                    autoClickRematch();
                }, 2000);
            } else {
                console.log('[SSBY] 未找到离开聊天按钮，直接点击重新匹配');
                // 直接点击重新匹配按钮
                setTimeout(() => {
                    console.log('[SSBY] 开始查找重新匹配按钮');
                    autoClickRematch();
                }, 500);
            }
        }

        // 站点"连接已断开"弹框是否可见
        function isDisconnectedPopupVisible() {
            const dialogs = document.querySelectorAll('.custom-popup-dialog');
            for (let i = 0; i < dialogs.length; i++) {
                const el = dialogs[i];
                if (!el.textContent || el.textContent.indexOf('连接已断开') < 0) continue;
                const rect = el.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) return true;
            }
            return false;
        }

        // 一键开启兼容模式（与设置里的开关共用同一状态）
        function enableNetCompat() {
            netCompatEnabled = true;
            try { localStorage.setItem('netCompatEnabled', 'true'); } catch (e) {}
            const t = document.querySelector('#netCompatToggle');
            if (t) {
                t.classList.add('active');
                t.setAttribute('aria-checked', 'true');
            }
            console.log('[SSBY] 已通过断连提示开启兼容模式');
            showToast('已开启兼容模式');
        }

        // 检测到断连弹框时，引导用户开启兼容模式
        function showDisconnectTip() {
            if (document.querySelector('.at-disconnect-tip-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-confirm-mask at-disconnect-tip-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal';
            modal.innerHTML = `
                <div class="at-modal-title">检测到连接断开</div>
                <div class="at-modal-content">可能是网络不稳定或浏览器多开导致。开启「网络不稳定兼容模式」后，脚本会改用页面点击方式切换，可明显减少断连。<br><br>也可以先点页面上的「确认」恢复后再决定。</div>
                <div class="at-modal-footer">
                    <button class="at-modal-btn at-modal-btn-cancel" id="atDisconnectLaterBtn">稍后</button>
                    <button class="at-modal-btn at-modal-btn-primary" id="atDisconnectEnableBtn">开启兼容模式</button>
                </div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);
            mask.onclick = function (e) { if (e.target === mask) mask.remove(); };
            modal.querySelector('#atDisconnectLaterBtn').onclick = function () { mask.remove(); };
            modal.querySelector('#atDisconnectEnableBtn').onclick = function () {
                enableNetCompat();
                mask.remove();
            };
        }

        // 读取当前对方ID：只认 WS 帧里的 partnerIdEncrypted（chatId 是随机会话号，不能当身份用）
        function getCurrentPartnerId() {
            const uid = SocketBridge.getPartnerUserId ? SocketBridge.getPartnerUserId() : '';
            return uid ? String(uid) : null;
        }

        // 当前会话号：用于判断"刚拉黑的是不是当前这一轮"
        function getCurrentSessionChatId() {
            const session = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
            return session && session.chatId ? String(session.chatId) : null;
        }

        // 某条拉黑记录是否刚好属于当前会话（属于则本轮放行）
        function isJustNowSession(record, id) {
            if (!record || record.userId !== id) return false;
            const currentChatId = getCurrentSessionChatId();
            // 聊天号拿不到时按当前会话放行，避免把正在看的人立即踢掉
            return !record.chatId || !currentChatId || record.chatId === currentChatId;
        }

        // 当前对方是否已被拉黑（手动黑名单 + 开启中的自动拉黑）
        function isPartnerBlocked() {
            const id = getCurrentPartnerId();
            if (!id) return false;
            // 刚手动拉黑的当前会话：人工操作优先，本轮完全不跳过
            if (isJustNowSession(blockJustNowSession, id)) return false;
            if (blockList.indexOf(id) >= 0) return true;
            if (leaveAutoBlockEnabled && autoBlockList.indexOf(id) >= 0 &&
                !isJustNowSession(autoBlockJustNowSession, id)) {
                return true;
            }
            return false;
        }

        function saveBlockList() {
            try {
                localStorage.setItem(BLOCK_LIST_KEY, JSON.stringify(blockList));
            } catch (e) {
                console.log('[SSBY] 保存黑名单失败:', e);
            }
        }

        function saveAutoBlockList() {
            try {
                localStorage.setItem(AUTO_BLOCK_LIST_KEY, JSON.stringify(autoBlockList));
            } catch (e) {
                console.log('[SSBY] 保存自动拉黑列表失败:', e);
            }
        }

        // 已存在时移到队首（最近碰到优先保留）
        function touchAutoBlock(id) {
            if (!leaveAutoBlockEnabled || !id) return;
            const idx = autoBlockList.indexOf(id);
            if (idx <= 0) return;
            autoBlockList.splice(idx, 1);
            autoBlockList.unshift(id);
            saveAutoBlockList();
            console.log('[SSBY] 自动拉黑命中，移到最前:', id);
        }

        // 新增/更新到队首；超过容量时淘汰队尾最久未遇到的记录
        function addAutoBlock(id) {
            if (!id) return;
            const idx = autoBlockList.indexOf(id);
            if (idx >= 0) autoBlockList.splice(idx, 1);
            autoBlockList.unshift(id);
            if (autoBlockList.length > AUTO_BLOCK_CAPACITY) {
                autoBlockList.length = AUTO_BLOCK_CAPACITY;
            }
            saveAutoBlockList();
            console.log('[SSBY] 已加入自动拉黑:', id, '(共' + autoBlockList.length + '条)');
        }

        function removeAutoBlock(id) {
            const idx = autoBlockList.indexOf(id);
            if (idx < 0) return;
            autoBlockList.splice(idx, 1);
            saveAutoBlockList();
            console.log('[SSBY] 已移出自动拉黑:', id);
        }

        // 离开时加入自动拉黑（男女通用）；匹配男生关闭时被直接跳过的男生不写入
        function autoBlockCurrentPartner() {
            if (!leaveAutoBlockEnabled) return;
            if (!currentPartnerGender) return;
            if (currentPartnerGender.indexOf('男生') >= 0 && !matchMaleEnabled) return;
            const id = getCurrentPartnerId();
            if (!id) return;
            addAutoBlock(id);
            autoBlockJustNowSession = { userId: id, chatId: getCurrentSessionChatId() };
        }

        // 拉黑 / 取消拉黑当前对方
        function togglePartnerBlock() {
            const id = getCurrentPartnerId();
            if (!id) {
                showToast('未检测到对方ID，无法拉黑');
                return;
            }
            const idx = blockList.indexOf(id);
            if (idx >= 0) {
                blockList.splice(idx, 1);
                if (blockJustNowSession && blockJustNowSession.userId === id) {
                    blockJustNowSession = null;
                }
                // 手动取消拉黑时一并移出自动拉黑，避免"取消了却还被自动跳过"
                removeAutoBlock(id);
                if (autoBlockJustNowSession && autoBlockJustNowSession.userId === id) {
                    autoBlockJustNowSession = null;
                }
                saveBlockList();
                console.log('[SSBY] 已取消拉黑:', id);
                showToast('已取消拉黑');
            } else {
                blockList.push(id);
                // 当前会话先放行，等换到新会话再遇到才跳过，方便用户反悔取消
                blockJustNowSession = { userId: id, chatId: getCurrentSessionChatId() };
                // 手动拉黑也放到自动拉黑队首（仅在功能开启时参与后续跳过）
                if (leaveAutoBlockEnabled) addAutoBlock(id);
                saveBlockList();
                console.log('[SSBY] 已拉黑:', id);
                showToast('已拉黑该用户');
            }
            updateBlockBtnState();
        }

        // 同步拉黑按钮的视觉状态（红色 = 当前对方已在黑名单）
        function updateBlockBtnState() {
            const id = getCurrentPartnerId();
            const blocked = !!id && blockList.indexOf(id) >= 0;
            blockBtn.classList.toggle('blocked', blocked);
            blockBtn.title = blocked ? '取消拉黑' : '拉黑对方';
        }

        // 自动聊天逻辑（性能优化版）
        function autoChatLoop() {
            loopCount++;
            console.log('[SSBY] ========== autoChatLoop() 开始 (第', loopCount, '次) ==========');
            console.log('[SSBY] 状态: 接口加速=' + (SocketBridge.isActive() ? '启用' : '未启用'));

            // 检测站点"连接已断开"弹框：已是兼容模式则完全不检测、不提示
            if (!netCompatEnabled) {
                const disconnected = isDisconnectedPopupVisible();
                if (!disconnected) {
                    disconnectTipShown = false; // 弹框已消失，下次再出现可再次提示
                } else if (!disconnectTipShown) {
                    disconnectTipShown = true;
                    showDisconnectTip();
                }
            }

            // 菜单开着时同步拉黑按钮状态，避免切换会话后颜色不更新
            if (isOpen) updateBlockBtnState();

            // 最近遇到的自动拉黑对象移到队首（LRU 保活）
            if (leaveAutoBlockEnabled) touchAutoBlock(getCurrentPartnerId());

            // 命中黑名单：直接跳过继续刷（刚手动拉黑的当前会话除外）
            if (isPartnerBlocked()) {
                console.log('[SSBY] 命中黑名单，跳过继续刷:', getCurrentPartnerId());
                leave();
                loopCount = 0;
                console.log('[SSBY] ========== autoChatLoop() 结束 ==========');
                return;
            }

            // 获取性别信息（带缓存）
            const genderInfo = getGenderInfo();

            // 统计：新会话计入匹配次数，并补全性别；同一会话只计一次
            const statsSession = SocketBridge.getSessionStart ? SocketBridge.getSessionStart() : null;
            if (genderInfo || statsSession) {
                Stats.recordSession(getStatsSessionKey(), genderInfo, statsSession && statsSession.at ? statsSession.at : undefined);
            }
            if (genderInfo) currentPartnerGender = genderInfo;

            // 接口不可用时，用 DOM 消息气泡数兜底统计对方是否开口
            updatePartnerMessageCountFromDom();

            if (!genderInfo || (!genderInfo.includes('女生') && !genderInfo.includes('男生'))) {
                console.log('[SSBY] 未检测到性别信息');
                console.log('[SSBY] ========== autoChatLoop() 结束 ==========');
                return;
            }

            const profile = getDialogueProfile(genderInfo);
            const genderLabel = profile.isMale ? '男生' : '女生';
            console.log('[SSBY] 检测到' + genderLabel);

            // 匹配男生关闭时，碰到男生仍然直接离开
            if (profile.isMale && !matchMaleEnabled) {
                console.log('[SSBY] 匹配男生未开启，男生直接跳过');
                leave();
                loopCount = 0;
                console.log('[SSBY] ========== autoChatLoop() 结束 ==========');
                return;
            }

            if (isPartnerLeft()) {
                // 对方离开，检查是否开启继续刷
                if (autoLeaveEnabled) {
                    console.log('[SSBY] ' + genderLabel + '离开，继续刷');
                    leave();
                    loopCount = 0;
                } else {
                    // 不继续刷也要记入自动拉黑，供之后再遇到时跳过
                    autoBlockCurrentPartner();
                    console.log('[SSBY] ' + genderLabel + '离开，但开关未开启，不执行离开');
                }
            } else {
                // 呼吸灯按会话开始时间计时：即使已打过招呼/刷新过页面，也能正常变绿
                startGreenTimer();

                // 检查是否已经打过招呼
                const currentGreeted = hasSentMessage();

                // 检测打招呼状态变化
                if (currentGreeted !== lastGreeted) {
                    console.log('[SSBY] 打招呼状态变化:', lastGreeted, '->', currentGreeted);
                    lastGreeted = currentGreeted;
                }

                if (currentGreeted) {
                    console.log('[SSBY] 已经打过招呼，检查第二句回复');
                    maybeSendSecondReply(profile);
                    // 只有对方真正聊了两句以上才降频；否则保持快速，方便对方秒退后立刻重刷
                    if (partnerMessageCount >= PARTNER_REPLY_THRESHOLD) {
                        console.log('[SSBY] 对方已回复', partnerMessageCount, '条，降低循环频率');
                        adjustLoopSpeed(true);
                    } else {
                        console.log('[SSBY] 对方仅回复', partnerMessageCount, '条，保持快速循环');
                        adjustLoopSpeed(false);
                    }
                } else {
                    console.log('[SSBY] 留下并发送' + genderLabel + '开场白');
                    stay(profile);
                    // 调整为快速循环
                    adjustLoopSpeed(false);
                }
            }
            console.log('[SSBY] ========== autoChatLoop() 结束 ==========');
        }

        // 调整循环速度
        function adjustLoopSpeed(slowMode) {
            if (!timer) return;
            
            const newInterval = slowMode ? SLOW_LOOP_INTERVAL : FAST_LOOP_INTERVAL;
            
            // 如果已经是目标间隔，不调整
            if (currentLoopInterval === newInterval) return;
            
            // 清除旧定时器，启动新定时器
            clearInterval(timer);
            currentLoopInterval = newInterval;
            timer = setInterval(autoChatLoop, newInterval);
            console.log('[SSBY] 调整循环速度:', newInterval, 'ms');
        }

        // 自动点击重新匹配按钮
        function autoClickRematch() {
            console.log('[SSBY] autoClickRematch() 函数被调用');
            // 方法1：通过类名查找
            const rematchBtns = document.querySelectorAll('.rematch-btn');
            console.log('[SSBY] 找到', rematchBtns.length, '个rematch-btn元素');
            for (let btn of rematchBtns) {
                const text = btn.textContent || '';
                console.log('[SSBY] rematch-btn 文本:', text);
                if (text.includes('重新匹配')) {
                    console.log('[SSBY] 找到重新匹配按钮（通过类名），准备点击');
                    btn.click();
                    return;
                }
            }

            // 方法2：遍历所有uni-view查找包含"重新匹配"的按钮
            const allViews = document.querySelectorAll('uni-view');
            console.log('[SSBY] 遍历', allViews.length, '个uni-view元素查找重新匹配按钮');
            for (let btn of allViews) {
                const text = btn.textContent || '';
                if (text === '重新匹配' || (text.includes('重新匹配') && text.trim() === '重新匹配')) {
                    console.log('[SSBY] 找到重新匹配按钮（通过遍历），准备点击');
                    btn.click();
                    return;
                }
            }
            console.log('[SSBY] 未找到重新匹配按钮');
        }

        // 点击离开聊天按钮
        function clickLeaveChatButton() {
            console.log('[SSBY] clickLeaveChatButton() 函数被调用');
            // 只在 partner-left-controls 容器内查找"离开聊天"按钮
            const controlsContainer = document.querySelector('.partner-left-controls');
            console.log('[SSBY] partner-left-controls 容器:', controlsContainer);
            if (controlsContainer) {
                const views = controlsContainer.querySelectorAll('uni-view');
                console.log('[SSBY] 在容器内找到', views.length, '个uni-view元素');
                for (let btn of views) {
                    const text = btn.textContent || '';
                    console.log('[SSBY] 检查按钮文本:', text);
                    if (text === '离开聊天' || text.includes('离开聊天')) {
                        console.log('[SSBY] 找到离开聊天按钮，准备点击');
                        btn.click();
                        return true;
                    }
                }
            }
            return clickLeaveButton();
        }

// 点击离开按钮（聊天界面中的"离开"按钮）
        function clickLeaveButton() {
            console.log('[SSBY] clickLeaveButton() 函数被调用');
            // 通过类名查找"离开"按钮
            const leaveBtn = document.querySelector('.leave-btn');
            console.log('[SSBY] leave-btn 元素:', leaveBtn);
            if (leaveBtn) {
                const text = leaveBtn.textContent || '';
                console.log('[SSBY] leave-btn 文本:', text);
                if (text === '离开' || text.includes('离开')) {
                    console.log('[SSBY] 找到离开按钮，准备点击');
                    leaveBtn.click();

                    // 延迟点击确认离开按钮（等待弹窗显示）
                    setTimeout(() => {
                        console.log('[SSBY] 开始查找确认离开弹窗按钮');
                        const confirmBtns = document.querySelectorAll('.uni-modal__btn_primary');
                        console.log('[SSBY] 找到', confirmBtns.length, '个uni-modal__btn_primary元素');
                        for (let btn of confirmBtns) {
                            const btnText = btn.textContent || '';
                            console.log('[SSBY] 按钮文本:', btnText);
                            if (btnText === '确认离开' || btnText.includes('确认离开')) {
                                console.log('[SSBY] 找到确认离开按钮，准备点击');
                                btn.click();
                                return true;
                            }
                        }
                        console.log('[SSBY] 未找到确认离开按钮');
                    }, 500); // 延迟500毫秒等待弹窗显示

                    return true;
                }
            }
            console.log('[SSBY] 未找到离开按钮');
            return false;
        }


        // 获取性别信息（带缓存）
        function getGenderInfo() {
            // 接口快通道：优先读取 socket 搭档资料
            if (SocketBridge.isActive()) {
                const p = SocketBridge.takePartner();
                if (p) {
                    if (p.gender === '男') adjustLoopSpeed(false);
                    console.log('[SSBY] 接口快通道读取性别:', p.gender === '男' ? '男生' : '女生');
                    return p.gender === '男' ? '男生' : '女生';
                }
                console.log('[SSBY] 接口缓存为空，回退 DOM 扫描性别');
            }
            const spans = document.querySelectorAll('span');
            console.log('[SSBY] 找到', spans.length, '个span元素');

            // 遍历查找性别信息
            for (let span of spans) {
                const text = span.textContent || '';
                if (text.includes('女生') || text.includes('男生')) {
                    console.log('[SSBY] 找到性别信息:', text);
                    console.log('[SSBY] 性别来源: DOM 扫描');

                    // 检查性别是否变化
                    if (lastGenderInfo !== text) {
                        console.log('[SSBY] 性别信息变化:', lastGenderInfo, '->', text);
                        lastGenderInfo = text;

                        // 如果是男生，立即设置为快速循环
                        if (text.includes('男生')) {
                            adjustLoopSpeed(false);
                        }
                    }
                    return text;
                }
            }

            // 如果之前有性别信息但现在找不到，清空缓存
            if (lastGenderInfo) {
                console.log('[SSBY] 性别信息消失，清空缓存');
                lastGenderInfo = null;
            }

            console.log('[SSBY] 未找到性别信息');
            return null;
        }

        // 对方是否已离开
        function isPartnerLeft() {
            const noticeEl = document.querySelector('.notice-message');
            if (noticeEl) {
                const text = noticeEl.textContent;
                const leftMessages = [
                    '对方离开了',
                    '您断开了连线',
                ];
                const result = leftMessages.some(msg => text.includes(msg));

                // 状态变化时才输出日志
                if (result !== lastPartnerLeft) {
                    console.log('[SSBY] 对方离开状态变化:', lastPartnerLeft, '->', result);
                    lastPartnerLeft = result;
                }
                return result;
            }
            return false;
        }

        // 获取消息输入框
        function getMsgInput() {
            return document.querySelector('#messageTextarea textarea') ||
                document.querySelector('.message-input textarea');
        }

        // 拖动逻辑
        let isDragging = false;
        let dragStarted = false;
        let dragStartX = 0, dragStartY = 0;
        let rootStartX = 0, rootStartY = 0;
        let lastTouchTs = 0; // 最近一次触摸时间，用于忽略触摸后浏览器补发的合成鼠标事件
        const DRAG_THRESHOLD = 5; // 超过5px才算拖动

        // 不恢复保存的位置，每次都使用CSS定义的固定初始位置（仍可拖动移动）
        // 初始化面板方向（需要在DOM添加后执行，这里先声明，在appendChild后调用）

        function clampPosition(x, y) {
            const w = root.offsetWidth || 64;
            const h = root.offsetHeight || 64;
            const maxX = window.innerWidth - w;
            const maxY = window.innerHeight - h;
            return {
                left: Math.max(0, Math.min(x, maxX)),
                top: Math.max(0, Math.min(y, maxY))
            };
        }

        function onDragStart(clientX, clientY) {
            isDragging = true;
            dragStarted = false;
            dragStartX = clientX;
            dragStartY = clientY;
            rootStartX = root.offsetLeft;
            rootStartY = root.offsetTop;
        }

        function onDragMove(clientX, clientY) {
            if (!isDragging) return;
            const dx = clientX - dragStartX;
            const dy = clientY - dragStartY;
            if (!dragStarted && (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD)) {
                dragStarted = true;
            }
            if (dragStarted) {
                const pos = clampPosition(rootStartX + dx, rootStartY + dy);
                root.style.left = pos.left + 'px';
                root.style.top = pos.top + 'px';
            }
        }

        function updatePanelDirection() {
            const centerX = root.offsetLeft + (root.offsetWidth || 64) / 2;
            if (centerX < window.innerWidth / 2) {
                root.classList.add('panel-left');
            } else {
                root.classList.remove('panel-left');
            }
        }

        function onDragEnd() {
            if (!isDragging) return;
            isDragging = false;
            if (dragStarted) {
                // 拖动了，重置单击计数
                singleClickCount = 0;
                if (singleClickTimer) { clearTimeout(singleClickTimer); singleClickTimer = null; }
                // 不保存位置，下次打开重置到固定初始位置
                updatePanelDirection();
                // 拖动了就不触发点击
                return;
            }
            // 没拖动则视为单击
            singleClickCount++;
            // 清除之前的定时器
            if (singleClickTimer) clearTimeout(singleClickTimer);
            // 800ms内累计点击，超时重置
            singleClickTimer = setTimeout(() => {
                singleClickCount = 0;
                singleClickTimer = null;
            }, 800);
            // 偶数次 = 完成一次双击
            if (singleClickCount % 2 === 1) {
                // 奇数次（第1、3、5...次），等待下一次点击
            } else {
                // 偶数次（第2、4...次）= 双击完成
                if (!hasShownTip) {
                    // 首次双击 → 提示用户，不打开菜单
                    showDoubleClickTip();
                    hasShownTip = true;
                } else {
                    // 之后的双击 → 正常打开/关闭菜单
                    updatePanelDirection();
                    isOpen = !isOpen;
                    root.classList.toggle('open', isOpen);
                    if (isOpen) updateBlockBtnState(); // 打开菜单时同步拉黑按钮状态
                }
                singleClickCount = 0;
                if (singleClickTimer) { clearTimeout(singleClickTimer); singleClickTimer = null; }
            }
        }

        // 显示双击提示
        function showDoubleClickTip() {
            if (document.querySelector('.at-double-click-tip')) return;
            const tip = document.createElement('div');
            tip.className = 'at-double-click-tip';
            tip.textContent = '👆 双击可打开菜单 拖拽可移动';
            document.body.appendChild(tip);
            // 触发动画
            requestAnimationFrame(() => {
                tip.classList.add('show');
            });
            // 2秒后自动消失
            setTimeout(() => {
                tip.classList.remove('show');
                setTimeout(() => { tip.remove(); }, 300);
            }, 2000);
        }

        // 通用轻提示（复用双击提示的样式，保证反馈风格统一）
        function showToast(text) {
            const old = document.querySelector('.at-double-click-tip');
            if (old) old.remove();
            const tip = document.createElement('div');
            tip.className = 'at-double-click-tip';
            tip.textContent = text;
            document.body.appendChild(tip);
            requestAnimationFrame(() => { tip.classList.add('show'); });
            setTimeout(() => {
                tip.classList.remove('show');
                setTimeout(() => { tip.remove(); }, 300);
            }, 1800);
        }

        // 重置黑名单的二次确认弹框
        function showResetBlockConfirm() {
            if (document.querySelector('.at-confirm-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-confirm-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal';
            modal.innerHTML = `
                <div class="at-modal-title">重置黑名单</div>
                <div class="at-modal-content">确定要清空黑名单吗？清空后，已拉黑的用户将不再被自动跳过。</div>
                <div class="at-modal-footer">
                    <button class="at-modal-btn at-modal-btn-cancel" id="atConfirmCancelBtn">取消</button>
                    <button class="at-modal-btn at-modal-btn-danger" id="atConfirmOkBtn">确认清空</button>
                </div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);
            mask.onclick = function (e) { if (e.target === mask) mask.remove(); };
            modal.querySelector('#atConfirmCancelBtn').onclick = function () { mask.remove(); };
            modal.querySelector('#atConfirmOkBtn').onclick = function () {
                blockList = [];
                blockJustNowSession = null;
                saveBlockList();
                mask.remove();
                // 设置弹框仍开着，同步按钮上的数量
                const btn = document.querySelector('#atResetBlockBtn');
                if (btn) btn.textContent = '清空（0）';
                updateBlockBtnState(); // 当前对方已不在黑名单，同步拉黑按钮颜色
                console.log('[SSBY] 黑名单已清空');
                showToast('黑名单已清空');
            };
        }

        // 清空自动拉黑名单的二次确认
        function showResetAutoBlockConfirm() {
            if (document.querySelector('.at-confirm-mask')) return;
            const mask = document.createElement('div');
            mask.className = 'at-confirm-mask';
            const modal = document.createElement('div');
            modal.className = 'at-modal';
            modal.innerHTML = `
                <div class="at-modal-title">清空自动拉黑</div>
                <div class="at-modal-content">确定要清空自动拉黑名单吗？清空后，之前因离开而自动拉黑的用户将不再被跳过。<br><br>手动黑名单不受影响。</div>
                <div class="at-modal-footer">
                    <button class="at-modal-btn at-modal-btn-cancel" id="atAutoBlockCancelBtn">取消</button>
                    <button class="at-modal-btn at-modal-btn-danger" id="atAutoBlockOkBtn">确认清空</button>
                </div>
            `;
            mask.appendChild(modal);
            document.body.appendChild(mask);
            mask.onclick = function (e) { if (e.target === mask) mask.remove(); };
            modal.querySelector('#atAutoBlockCancelBtn').onclick = function () { mask.remove(); };
            modal.querySelector('#atAutoBlockOkBtn').onclick = function () {
                autoBlockList = [];
                autoBlockJustNowSession = null;
                saveAutoBlockList();
                mask.remove();
                const btn = document.querySelector('#atResetAutoBlockBtn');
                if (btn) btn.textContent = '清空（0/' + AUTO_BLOCK_CAPACITY + '）';
                console.log('[SSBY] 自动拉黑列表已清空');
                showToast('自动拉黑已清空');
            };
        }

        // 鼠标事件
        mainBtn.addEventListener('mousedown', function(e) {
            // 触摸后浏览器补发的合成鼠标事件，忽略，避免单击被重复计数成"双击"
            if (Date.now() - lastTouchTs < 600) return;
            e.preventDefault();
            onDragStart(e.clientX, e.clientY);
        });
        document.addEventListener('mousemove', function(e) {
            if (isDragging) {
                e.preventDefault();
                onDragMove(e.clientX, e.clientY);
            }
        });
        document.addEventListener('mouseup', function() {
            // 触摸后浏览器补发的合成鼠标事件，忽略
            if (Date.now() - lastTouchTs < 600) return;
            onDragEnd();
        });

        // 触摸事件
        mainBtn.addEventListener('touchstart', function(e) {
            lastTouchTs = Date.now();
            if (e.touches.length === 1) {
                const t = e.touches[0];
                onDragStart(t.clientX, t.clientY);
            }
        }, { passive: true });
        document.addEventListener('touchmove', function(e) {
            if (isDragging && dragStarted) {
                e.preventDefault();
            }
            if (isDragging && e.touches.length === 1) {
                const t = e.touches[0];
                onDragMove(t.clientX, t.clientY);
            }
        }, { passive: false });
        document.addEventListener('touchend', function() {
            lastTouchTs = Date.now();
            onDragEnd();
        });

        // 组装
        panel.appendChild(switchBtn);
        panel.appendChild(settingBtn);
        panel.appendChild(vipBtn);
        panel.appendChild(statsBtn);
        panel.appendChild(blockBtn);
        blockBtn.onclick = togglePartnerBlock;
        root.appendChild(mainBtn);
        root.appendChild(panel);
        document.body.appendChild(root);
        SocketBridge.bind({
            isOn: function () { return isOn; },
            fallbackLeave: domLeave,
            // 新会话建立时先记一次匹配，性别后面由主循环补齐
            onPartnerConnected: function (info) {
                if (!info) return;
                // 最近遇到的用户若已在自动拉黑里，移到队首
                if (leaveAutoBlockEnabled && info.userId) touchAutoBlock(String(info.userId));
                if (!isOn) return;
                const id = info.chatId || info.userId;
                if (!id) return;
                Stats.recordSession('s:' + String(id), info.gender, info.at);
            },
            // 累计对方发来的消息条数，用于判断是否已聊够两句再降频
            // 只有当前会话已建立（收到 connected）才统计对方行为，避免匹配期间的服务端事件污染计数
            onPartnerMessage: function () {
                if (!SocketBridge.getSessionStart || !SocketBridge.getSessionStart()) return;
                partnerMessageCount++;
                console.log('[SSBY] 对方消息计数:', partnerMessageCount);
            },
            // 对方任意反馈（除心跳）都算有回应，取消超时跳过
            onPartnerActivity: function (event) {
                if (!SocketBridge.getSessionStart || !SocketBridge.getSessionStart()) return;
                partnerActivityCount++;
                if (silentTimer) {
                    console.log('[SSBY] 对方有反馈（' + event + '），取消超时跳过');
                }
                clearSilentTimer();
            }
        });
        // 初始化呼吸光
        updateBreath(state);
        // 初始化面板展开方向
        updatePanelDirection();
    }

    // 初始化
    console.log('[SSBY] ========== 脚本开始初始化 ==========');
    // document-start 下需等 body 就绪再挂载悬浮球（接口桥接已在顶部提前安装）
    if (document.body) {
        createAssistiveTouchMenu();
    } else {
        document.addEventListener('DOMContentLoaded', function () {
            createAssistiveTouchMenu();
        }, { once: true });
    }
    console.log('[SSBY] ========== 脚本初始化完成 ==========');
})();

