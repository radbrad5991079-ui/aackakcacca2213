const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const obsLib = require('obs-websocket-js');
const OBSWebSocket = obsLib.OBSWebSocket || obsLib.default || obsLib;

const TARGET_URL = process.env.TARGET_URL || 'https://example.com';
const STREAM_KEY = (process.env.OKRU_KEY || '').trim();
const DURATION_MIN = parseInt(process.env.DURATION_MIN || '5', 10);

const RES_W = 1280;
const RES_H = 720;
const BITRATE = 2500;

if (!STREAM_KEY) {
    console.error('Error: OKRU_KEY missing hai!');
    process.exit(1);
}

function setupOBSConfig() {
    const obsDir = path.join(os.homedir(), '.config', 'obs-studio');
    const profileDir = path.join(obsDir, 'basic', 'profiles', 'Untitled');
    const sceneDir = path.join(obsDir, 'basic', 'scenes');
    const wsDir = path.join(obsDir, 'plugin_config', 'obs-websocket');

    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    // Zaroori: First-run popup aur auto-config wizard band karne ke liye
    fs.writeFileSync(path.join(obsDir, 'global.ini'),
        `[General]\nLicenseAccepted=true\nFirstRun=true\n` +
        `[BasicWindow]\nShowAutoConfig=false\nWarned=true\n` +
        `[OBSWebSocket]\nServerEnabled=true\nServerPort=4455\nServerPassword=secret\n`
    );

    fs.writeFileSync(path.join(wsDir, 'config.json'), JSON.stringify({
        server_enabled: true,
        server_port: 4455,
        auth_required: true,
        server_password: 'secret'
    }, null, 2));

    fs.writeFileSync(path.join(profileDir, 'basic.ini'),
        `[General]\nName=Untitled\n` +
        `[Video]\nBaseCX=${RES_W}\nBaseCY=${RES_H}\nOutputCX=${RES_W}\nOutputCY=${RES_H}\nFPSCommon=30\n` +
        `[Output]\nMode=Advanced\nReconnect=true\nRetryDelay=3\nMaxRetries=10\n` +
        `[AdvOut]\nTrackIndex=1\nRecType=Standard\nEncoder=obs_x264\nStreamEncoder=obs_x264\n`
    );

    fs.writeFileSync(path.join(profileDir, 'streamEncoder.json'), JSON.stringify({
        rate_control: 'CBR',
        bitrate: BITRATE,
        keyint_sec: 2,
        preset: 'ultrafast',
        tune: 'zerolatency'
    }, null, 2));

    fs.writeFileSync(path.join(profileDir, 'service.json'), JSON.stringify({
        type: 'rtmp_custom',
        settings: {
            server: 'rtmp://vsu.okcdn.ru/input/',
            key: STREAM_KEY
        }
    }, null, 2));

    fs.writeFileSync(path.join(sceneDir, 'Untitled.json'), JSON.stringify({
        current_scene: 'MainScene',
        current_program_scene: 'MainScene',
        name: 'Untitled',
        scene_order: [{ name: 'MainScene' }],
        sources: [
            { id: 'xshm_input', name: 'Screen', settings: { show_cursor: false } },
            { id: 'pulse_output_capture', name: 'Audio', settings: {} },
            {
                id: 'scene',
                name: 'MainScene',
                settings: {
                    items: [
                        { name: 'Screen', id: 1, visible: true },
                        { name: 'Audio', id: 2, visible: true }
                    ]
                }
            }
        ]
    }, null, 2));
}

async function main() {
    console.log('[1] OBS config bana rahe hain...');
    setupOBSConfig();

    console.log('[2] OBS start kar rahe hain...');
    const obsProcess = spawn('obs', [
        '--profile', 'Untitled',
        '--collection', 'Untitled',
        '--startstreaming',
        '--minimize-to-tray',
        '--disable-updater'
    ], {
        env: {
            ...process.env,
            QT_QPA_PLATFORM: 'xcb',
            DBUS_SESSION_BUS_ADDRESS: ''
        }
    });

    // Real OBS logs console par dikhane ke liye
    obsProcess.stdout.on('data', (d) => {
        const line = d.toString().trim();
        if (line) console.log(`[OBS]: ${line}`);
    });
    obsProcess.stderr.on('data', (d) => {
        const line = d.toString().trim();
        if (line) console.log(`[OBS ERR]: ${line}`);
    });

    await new Promise(r => setTimeout(r, 6000));

   console.log('[3] OBS WebSocket se connect kar rahe hain...');
    const obs = new OBSWebSocket();
    let obsConnected = false;
    for (let i = 1; i <= 12; i++) {
        try {
            await obs.connect('ws://127.0.0.1:4455', 'secret');
            obsConnected = true;
            console.log(`[+] OBS WebSocket connected (attempt ${i})!`);
            break;
        } catch (e) {
            console.log(`[...] OBS ready nahi (${i}/12), 2s wait...`);
            await new Promise(r => setTimeout(r, 2000));
        }
    }
    if (!obsConnected) {
        throw new Error('OBS WebSocket 24s baad bhi start nahi hua.');
    }

    const svc = await obs.call('GetStreamServiceSettings');
    console.log('[OBS SERVICE]:', svc.streamServiceType, svc.streamServiceSettings.server);

    try {
        await obs.call('StartStream');
        console.log('[+] StartStream command bhej diya gaya.');
    } catch (e) {
        console.log('[!] StartStream error:', e.message);
    }

    console.log(`[4] Browser open karke URL load kar rahe hain: ${TARGET_URL}`);
    const browser = await puppeteer.launch({
        headless: false,
        defaultViewport: { width: RES_W, height: RES_H },
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--kiosk',
            '--start-fullscreen',
            '--autoplay-policy=no-user-gesture-required',
            `--window-size=${RES_W},${RES_H}`,
            '--proxy-server=socks5://127.0.0.1:40000'
        ]
    });

    const page = (await browser.pages())[0];
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });

    // Har 10 second baad check karein ke waqai bytes OK.ru ko ja rahe hain ya nahi
    const statusInterval = setInterval(async () => {
        try {
            const st = await obs.call('GetStreamStatus');
            const mb = (st.outputBytes / (1024 * 1024)).toFixed(2);
            console.log(`[STATS] Active: ${st.outputActive} | Reconnecting: ${st.outputReconnecting} | Sent: ${mb} MB | Skipped Frames: ${st.outputSkippedFrames}`);
        } catch (e) {
            console.log('[STATS ERR]:', e.message);
        }
    }, 10000);

    console.log(`[5] Ab ${DURATION_MIN} minute tak stream chalti rahegi...`);
    await new Promise(r => setTimeout(r, DURATION_MIN * 60 * 1000));

    clearInterval(statusInterval);
    console.log('[6] Time khatam -> Stream stop...');
    await obs.call('StopStream').catch(() => {});
    await browser.close().catch(() => {});
    obsProcess.kill('SIGKILL');
    process.exit(0);
}

main().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
});
