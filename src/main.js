import Alpine from 'alpinejs';
import persist from '@alpinejs/persist';
import './style.css';

Alpine.plugin(persist);

const MIDI = {
    MIN: 0,
    MAX: 127,
    MID: 64,
    CC_STATUS: 0xB0,
    REALTIME_THRESHOLD: 0xF8,
    SYSTEM_REALTIME: { START: 0xFA, CONTINUE: 0xFB, STOP: 0xFC, CLOCK: 0xF8 }
};

const LFO = {
    COUNT: 4,
    RATE_MIN: 0,
    RATE_MAX: 3000,
    RATE_DEFAULT: 100,
    AMOUNT_MIN: 0,
    AMOUNT_MAX: 100,
    AMOUNT_DEFAULT: 50,
    PHASE_MULTIPLIER: 100
};

const TIME = {
    DOUBLE_CLICK_WINDOW: 300,
    CONNECTION_SUCCESS_DISPLAY: 2000,
    CONNECTION_ERROR_DISPLAY: 5000,
    MIDI_TIMESTAMP_MASK: 8191,
    MIDI_TIMESTAMP_SHIFT: 7,
    MIDI_STATUS_MASK: 0xBF,
    MIDI_STATUS_FLAG: 0x80
};

const UI = {
    SLIDER_SENSITIVITY: 1.5,
    LFO_CANVAS_DRAG_DIVISOR: 2
};

// OP-1 Field encoder CC mappings (fixed by device)
// Blue=1, Ochre=2, Gray=3, Orange=4
const OP1_ENCODER_CCS = [1, 2, 3, 4];
const OP1_ENCODER_NAMES = ['T1', 'T2', 'T3', 'T4'];

const createMidiController = () => {
    let connectionType = null;
    let bluetoothDevice = null;
    let midiCharacteristic = null;
    let midiAccess = null;
    let midiOutput = null;
    let midiInput = null;
    let isSending = false;
    let sendQueue = [];
    let disconnectListener = null;
    let clockListener = null;

    const timestampGenerator = () => {
        let localTime = performance.now() & TIME.MIDI_TIMESTAMP_MASK;
        return [((localTime >> TIME.MIDI_TIMESTAMP_SHIFT) | TIME.MIDI_STATUS_FLAG) & TIME.MIDI_STATUS_MASK, (localTime & 0x7F) | TIME.MIDI_STATUS_FLAG];
    };

    const midiEncoder = (midiData) => {
        let midiBLEmessage = [timestampGenerator()[0]];
        for (let pos = 0; pos < midiData.length; pos++) {
            if ((midiData[pos] >>> 7) === 1) midiBLEmessage.push(timestampGenerator()[1]);
            midiBLEmessage.push(midiData[pos]);
        }
        return midiBLEmessage;
    };

    const processQueue = () => {
        if (isSending || sendQueue.length === 0) return;
        const msg = sendQueue.shift();
        isSending = true;

        const sendNext = () => {
            isSending = false;
            if (sendQueue.length > 0) setTimeout(processQueue, 0);
        };

        try {
            if (connectionType === 'ble' && midiCharacteristic) {
                const bleMidiData = new Uint8Array(midiEncoder(msg.data));
                midiCharacteristic.writeValue(bleMidiData)
                    .then(() => { msg.resolve(); sendNext(); })
                    .catch(error => { msg.reject(error); sendNext(); });
            } else if (connectionType === 'usb' && midiOutput) {
                midiOutput.send(msg.data);
                msg.resolve();
                sendNext();
            } else {
                msg.resolve();
                sendNext();
            }
        } catch (error) {
            msg.reject(error);
            sendNext();
        }
    };

    const clearQueue = () => {
        while (sendQueue.length > 0) sendQueue.shift().resolve();
    };

    const sendMidiData = (data) => {
        return new Promise((resolve, reject) => {
            sendQueue.push({ data, resolve, reject });
            if (!isSending) setTimeout(processQueue, 0);
        });
    };

    const sendCC = (channel, controller, value) => sendMidiData([MIDI.CC_STATUS + channel, controller, value]);

    const handleMidiMessage = (data) => {
        if (data[0] === MIDI.SYSTEM_REALTIME.CLOCK && clockListener) {
            clockListener();
        }
    };

    const parseBleMessage = (data) => {
        const messages = [];
        let i = 1;
        while (i < data.length) {
            if (data[i] & 0x80) i++;
            if (i >= data.length) break;
            const status = data[i];
            if (status >= 0xF8) {
                messages.push([status]);
            }
            i++;
        }
        return messages;
    };

    const connectBle = async () => {
        if (!navigator.bluetooth) throw new Error('Web Bluetooth API not supported');

        const MIDI_SERVICE_UUID = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
        const MIDI_IO_CHARACTERISTIC_UUID = '7772e5db-3868-4112-a1a9-f2669d106bf3';

        bluetoothDevice = await navigator.bluetooth.requestDevice({
            filters: [{ services: [MIDI_SERVICE_UUID] }],
            optionalServices: [MIDI_SERVICE_UUID]
        });

        const server = await bluetoothDevice.gatt.connect();
        const service = await server.getPrimaryService(MIDI_SERVICE_UUID);
        midiCharacteristic = await service.getCharacteristic(MIDI_IO_CHARACTERISTIC_UUID);
        connectionType = 'ble';

        await midiCharacteristic.startNotifications();
        midiCharacteristic.addEventListener('characteristicvaluechanged', (event) => {
            const data = new Uint8Array(event.target.value.buffer);
            parseBleMessage(data).forEach(handleMidiMessage);
        });

        bluetoothDevice.addEventListener('gattserverdisconnected', () => {
            connectionType = null;
            midiCharacteristic = null;
            bluetoothDevice = null;
            clearQueue();
            if (disconnectListener) disconnectListener('ble');
        });

        return bluetoothDevice;
    };

    const connectUsb = async () => {
        if (!navigator.requestMIDIAccess) throw new Error('Web MIDI API not supported');

        midiAccess = await navigator.requestMIDIAccess({ sysex: true });
        const outputs = Array.from(midiAccess.outputs.values());
        const inputs = Array.from(midiAccess.inputs.values());

        if (outputs.length === 0) throw new Error('No MIDI output devices found');

        const findOp1 = (ports) => ports.find(p => p.name?.toLowerCase().includes('op-1') || p.name?.toLowerCase().includes('op1'));
        
        midiOutput = findOp1(outputs) || outputs[0];
        midiInput = findOp1(inputs) || inputs[0];

        if (midiInput) {
            midiInput.onmidimessage = (event) => handleMidiMessage(event.data);
        }

        connectionType = 'usb';

        midiAccess.onstatechange = (event) => {
            if (event.port === midiOutput && event.port.state === 'disconnected') {
                connectionType = null;
                midiOutput = null;
                midiInput = null;
                clearQueue();
                if (disconnectListener) disconnectListener('usb');
            }
        };

        return midiOutput;
    };

    return {
        sendCC, connectBle, connectUsb, clearQueue,
        setDisconnectListener: (cb) => disconnectListener = cb,
        setClockListener: (cb) => clockListener = cb
    };
};

Alpine.data('knob', (config) => ({
    knobData: { value: 0 },
    dragState: { isDragging: false, startValue: 0, initialY: 0 },
    lastTapTime: 0,

    startDrag(event) {
        event.preventDefault();

        if (config.doubleClickReset !== undefined) {
            const now = Date.now();
            if (this.lastTapTime && (now - this.lastTapTime) < TIME.DOUBLE_CLICK_WINDOW) {
                this.setValue(config.doubleClickReset);
                this.lastTapTime = 0;
                return;
            }
            this.lastTapTime = now;
        }

        this.dragState.isDragging = true;
        this.dragState.startValue = this.knobData.value;
        this.dragState.initialY = event.type === 'touchstart' ? event.touches[0].clientY : event.clientY;

        const handleMove = (e) => this.handleMove(e);
        const handleEnd = () => {
            document.removeEventListener('mousemove', handleMove);
            document.removeEventListener('touchmove', handleMove);
            document.removeEventListener('mouseup', handleEnd);
            document.removeEventListener('touchend', handleEnd);
            this.dragState.isDragging = false;
        };

        document.addEventListener('mousemove', handleMove);
        document.addEventListener('touchmove', handleMove);
        document.addEventListener('mouseup', handleEnd);
        document.addEventListener('touchend', handleEnd);
    },

    handleMove(event) {
        if (!this.dragState.isDragging) return;
        const currentY = event.type === 'touchmove' ? event.touches[0].clientY : event.clientY;
        const deltaY = currentY - this.dragState.initialY;
        const sensitivity = config.sensitivity || UI.SLIDER_SENSITIVITY;
        const valueDelta = Math.round(-deltaY / sensitivity);
        const minValue = config.minValue || MIDI.MIN;
        const maxValue = config.maxValue || MIDI.MAX;
        const newValue = Math.max(minValue, Math.min(maxValue, this.dragState.startValue + valueDelta));
        if (this.knobData.value !== newValue) this.setValue(newValue);
    },

    setValue(value) {
        this.knobData.value = value;
        if (config.onChange) config.onChange(value);
    }
}));

Alpine.data('op1LfoController', () => ({
    status: '',
    isConnected: false,
    connecting: false,
    isFullscreen: false,
    currentTheme: 'system',
    midi: null,
    lfoStartTime: null,
    lfoPhases: [0, 0, 0, 0],
    lastSentCCValues: {},
    animationFrameId: null,

    // Clock sync
    syncToExternalClock: Alpine.$persist(false).as('op1lfo-syncExternal'),
    clockTicks: [],
    
    bpm: Alpine.$persist(120).as('op1lfo-bpm'),
    midiChannel: Alpine.$persist(1).as('op1lfo-midiChannel'),

    lfos: Alpine.$persist([
        { enabled: true, shape: 'sine', rate: LFO.RATE_DEFAULT, amount: LFO.AMOUNT_DEFAULT, phase: 0, pwm: 50 },
        { enabled: true, shape: 'triangle', rate: LFO.RATE_DEFAULT, amount: LFO.AMOUNT_DEFAULT, phase: 0, pwm: 50 },
        { enabled: false, shape: 'square', rate: LFO.RATE_DEFAULT, amount: LFO.AMOUNT_DEFAULT, phase: 0, pwm: 50 },
        { enabled: false, shape: 'saw', rate: LFO.RATE_DEFAULT, amount: LFO.AMOUNT_DEFAULT, phase: 0, pwm: 50 }
    ]).as('op1lfo-lfos'),

    // Fixed CC for each LFO (matches OP-1 Field encoders)
    getLfoCC(index) {
        return OP1_ENCODER_CCS[index];
    },

    getLfoName(index) {
        return OP1_ENCODER_NAMES[index];
    },

    // OP-1 Field knob colors
    lfoColors: ['#4a7c9b', '#c4a35a', '#888888', '#e07020'],

    init() {
        this.initTheme();
        this.midi = createMidiController();
        this.setupFullscreenListener();

        this.midi.setDisconnectListener((type) => {
            this.isConnected = false;
            this.lastSentCCValues = {};
            this.status = `${type === 'ble' ? 'Bluetooth' : 'USB'} disconnected`;
            setTimeout(() => this.status = '', TIME.CONNECTION_ERROR_DISPLAY);
        });

        this.midi.setClockListener(() => this.onMidiClock());

        // Draw canvases after layout
        this.$nextTick(() => {
            setTimeout(() => {
                for (let i = 0; i < LFO.COUNT; i++) this.drawLfoWaveform(i);
            }, 50);
        });

        // Redraw on resize
        window.addEventListener('resize', () => {
            for (let i = 0; i < LFO.COUNT; i++) {
                const canvas = document.getElementById(`lfo-canvas-${i}`);
                if (canvas) { canvas.width = 0; canvas.height = 0; }
            }
            setTimeout(() => {
                for (let i = 0; i < LFO.COUNT; i++) this.drawLfoWaveform(i);
            }, 50);
        });

        // Always running - start the LFO loop
        this.lfoStartTime = performance.now() / 1000;
        this.runLfoLoop();
    },

    async connect(type) {
        this.connecting = true;
        const connectionName = type === 'ble' ? 'Bluetooth' : 'USB MIDI';
        this.status = `Connecting to ${connectionName}...`;

        try {
            await (type === 'ble' ? this.midi.connectBle() : this.midi.connectUsb());
            this.isConnected = true;
            this.lastSentCCValues = {};
            this.status = `Connected via ${connectionName}`;
            setTimeout(() => this.status = '', TIME.CONNECTION_SUCCESS_DISPLAY);
        } catch (error) {
            this.status = `Connection failed: ${error.message}`;
            setTimeout(() => this.status = '', TIME.CONNECTION_ERROR_DISPLAY);
        } finally {
            this.connecting = false;
        }
    },

    // MIDI Clock - 24 PPQN
    onMidiClock() {
        if (!this.syncToExternalClock) return;

        const now = performance.now();
        this.clockTicks.push(now);
        
        // Keep last 48 ticks (2 beats worth) for averaging
        if (this.clockTicks.length > 48) {
            this.clockTicks.shift();
        }

        // Need at least 24 ticks to calculate BPM
        if (this.clockTicks.length >= 24) {
            const oldest = this.clockTicks[0];
            const newest = this.clockTicks[this.clockTicks.length - 1];
            const tickCount = this.clockTicks.length - 1;
            const avgTickMs = (newest - oldest) / tickCount;
            
            // 24 ticks = 1 beat, so BPM = 60000 / (avgTickMs * 24)
            const calculatedBpm = Math.round(60000 / (avgTickMs * 24));
            
            // Only update if reasonable and different
            if (calculatedBpm >= 20 && calculatedBpm <= 400 && calculatedBpm !== this.bpm) {
                this.bpm = calculatedBpm;
                for (let i = 0; i < LFO.COUNT; i++) this.drawLfoWaveform(i);
            }
        }
    },

    onBpmInput() {
        // Manual BPM input - redraw waveforms
        for (let i = 0; i < LFO.COUNT; i++) this.drawLfoWaveform(i);
    },

    runLfoLoop() {
        const loop = () => {
            const currentTime = performance.now() / 1000;
            const elapsedTime = currentTime - this.lfoStartTime;
            this.processLfos(elapsedTime);
            this.animationFrameId = requestAnimationFrame(loop);
        };
        this.animationFrameId = requestAnimationFrame(loop);
    },

    processLfos(elapsedTime) {
        if (!this.isConnected) return;
        
        const channel = (this.midiChannel - 1) & 0x0F;

        this.lfos.forEach((lfo, index) => {
            if (!lfo.enabled || lfo.amount === LFO.AMOUNT_DEFAULT) return;

            const cc = OP1_ENCODER_CCS[index];
            const hz = Math.max(0.001, lfo.rate / LFO.PHASE_MULTIPLIER);
            const absolutePhase = (2 * Math.PI * hz * elapsedTime) % (2 * Math.PI);
            const phaseOffset = (lfo.phase / MIDI.MAX) * 2 * Math.PI;
            const effectivePhase = (absolutePhase + phaseOffset) % (2 * Math.PI);

            const pwm = Math.max(0.01, Math.min(0.99, (lfo.pwm ?? 50) / 100));
            const cyclePos = effectivePhase / (2 * Math.PI);

            const shapeVal = this.calculateShapeValue(lfo.shape, cyclePos, pwm);

            const distanceFromCenter = Math.abs(lfo.amount - LFO.AMOUNT_DEFAULT);
            const scaledAmount = distanceFromCenter * (MIDI.MID / 50);
            const lfoValue = Math.max(MIDI.MIN, Math.min(MIDI.MAX, MIDI.MID + scaledAmount * shapeVal));

            this.sendValidatedCC(channel, cc, Math.round(lfoValue));
        });
    },

    calculateShapeValue(shape, cyclePos, pwm) {
        switch (shape) {
            case 'sine': {
                const skewedPos = cyclePos < pwm ? (cyclePos / pwm) * 0.5 : 0.5 + ((cyclePos - pwm) / (1 - pwm)) * 0.5;
                return Math.sin(skewedPos * 2 * Math.PI);
            }
            case 'triangle':
                return cyclePos < pwm ? -1 + (cyclePos / pwm) * 2 : 1 - ((cyclePos - pwm) / (1 - pwm)) * 2;
            case 'square':
                return cyclePos < pwm ? 1 : -1;
            case 'saw': {
                if (pwm <= 0.5) {
                    const delay = (0.5 - pwm) * 2;
                    if (cyclePos < delay) return 0;
                    return -1 + ((cyclePos - delay) / (1 - delay)) * 2;
                }
                const sawDuration = (1 - pwm) * 2;
                return cyclePos > sawDuration ? 0 : -1 + (cyclePos / sawDuration) * 2;
            }
            case 'revsaw': {
                if (pwm <= 0.5) {
                    const delay = (0.5 - pwm) * 2;
                    if (cyclePos < delay) return 0;
                    return 1 - ((cyclePos - delay) / (1 - delay)) * 2;
                }
                const sawDuration = (1 - pwm) * 2;
                return cyclePos > sawDuration ? 0 : 1 - (cyclePos / sawDuration) * 2;
            }
            case 'noise':
                return Math.random() * 2 - 1;
            default:
                return 0;
        }
    },

    sendValidatedCC(channel, cc, value) {
        const clampedValue = Math.max(MIDI.MIN, Math.min(MIDI.MAX, Math.round(value)));
        const key = `${channel}-${cc}`;
        if (this.lastSentCCValues[key] === clampedValue) return;
        this.lastSentCCValues[key] = clampedValue;
        this.midi.sendCC(channel, cc, clampedValue);
    },

    initTheme() {
        const savedTheme = localStorage.getItem('op1lfo-theme');
        const applyTheme = (theme) => {
            const isDark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
            document.documentElement.classList.remove('dark-theme', 'light-theme');
            document.documentElement.classList.add(isDark ? 'dark-theme' : 'light-theme');
            document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark ? '#1a1a1a' : '#e2e2e4');
        };
        this.currentTheme = savedTheme || 'system';
        applyTheme(this.currentTheme);
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
            if (this.currentTheme === 'system') applyTheme('system');
        });
    },

    toggleTheme() {
        const root = document.documentElement;
        root.classList.add('no-transitions');
        const isDark = this.currentTheme === 'system' ? window.matchMedia('(prefers-color-scheme: dark)').matches : this.currentTheme === 'dark';
        root.classList.remove('dark-theme', 'light-theme');
        this.currentTheme = isDark ? 'light' : 'dark';
        root.classList.add(this.currentTheme === 'dark' ? 'dark-theme' : 'light-theme');
        document.querySelector('meta[name="theme-color"]')?.setAttribute('content', this.currentTheme === 'dark' ? '#1a1a1a' : '#e2e2e4');
        localStorage.setItem('op1lfo-theme', this.currentTheme);
        requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('no-transitions')));
    },

    toggleFullscreen() {
        document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.();
    },

    setupFullscreenListener() {
        document.addEventListener('fullscreenchange', () => this.isFullscreen = !!document.fullscreenElement);
    },

    setupCanvas(canvas) {
        const dpr = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        canvas.style.width = rect.width + 'px';
        canvas.style.height = rect.height + 'px';
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        canvas._logicalWidth = rect.width;
        canvas._logicalHeight = rect.height;
        return ctx;
    },

    drawLfoWaveform(index) {
        const canvas = document.getElementById(`lfo-canvas-${index}`);
        if (!canvas) return;

        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== rect.width * dpr || canvas.height !== rect.height * dpr) {
            this.setupCanvas(canvas);
        }

        const ctx = canvas.getContext('2d');
        const width = canvas._logicalWidth || rect.width;
        const height = canvas._logicalHeight || rect.height;
        const centerY = height / 2;

        const textColor = getComputedStyle(document.documentElement).getPropertyValue('--text-color').trim();
        const lfoColor = this.lfoColors[index];

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.restore();

        const lfo = this.lfos[index];
        const amount = lfo.amount - LFO.AMOUNT_DEFAULT;
        const maxAmplitude = centerY - 4;
        const amplitude = Math.abs(amount) / LFO.AMOUNT_DEFAULT * maxAmplitude;
        const hz = lfo.rate / LFO.PHASE_MULTIPLIER;
        const timeSpan = 60 / this.bpm * 4;
        const cycles = hz * timeSpan;

        // Center line
        ctx.strokeStyle = textColor;
        ctx.globalAlpha = 0.15;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        ctx.lineTo(width, centerY);
        ctx.stroke();
        ctx.globalAlpha = 1.0;
        ctx.setLineDash([]);

        const pwm = (lfo.pwm ?? 50) / 100;
        ctx.strokeStyle = lfoColor;
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();

        const samplePoints = width * 2;
        for (let i = 0; i <= samplePoints; i++) {
            const x = (i / samplePoints) * width;
            const basePhase = (i / samplePoints) * cycles * 2 * Math.PI;
            const phaseOffset = (lfo.phase / MIDI.MAX) * 2 * Math.PI;
            const phase = basePhase + phaseOffset;
            const cyclePos = ((phase / (2 * Math.PI)) % 1 + 1) % 1;

            let y = this.calculateShapeValue(lfo.shape, cyclePos, pwm);
            y = amount >= 0 ? y * amplitude : -y * amplitude;
            y = centerY - y;

            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
    },

    startCanvasDrag(event, index) {
        event.preventDefault();
        let startY = event.type === 'touchstart' ? event.touches[0].clientY : event.clientY;
        let startX = event.type === 'touchstart' ? event.touches[0].clientX : event.clientX;
        let startAmount = this.lfos[index].amount;
        let startPhase = this.lfos[index].phase;

        const handleDrag = (e) => {
            e.preventDefault();
            const clientY = e.type === 'touchmove' ? e.touches[0].clientY : e.clientY;
            const clientX = e.type === 'touchmove' ? e.touches[0].clientX : e.clientX;
            const deltaY = startY - clientY;
            const deltaX = startX - clientX;
            
            this.lfos[index].amount = Math.max(LFO.AMOUNT_MIN, Math.min(LFO.AMOUNT_MAX, startAmount + Math.round(deltaY / UI.LFO_CANVAS_DRAG_DIVISOR)));
            this.lfos[index].phase = ((startPhase + Math.round(deltaX / UI.LFO_CANVAS_DRAG_DIVISOR)) % (MIDI.MAX + 1) + (MIDI.MAX + 1)) % (MIDI.MAX + 1);
            this.$nextTick(() => this.drawLfoWaveform(index));
        };

        const endDrag = () => {
            document.removeEventListener('mousemove', handleDrag);
            document.removeEventListener('touchmove', handleDrag);
            document.removeEventListener('mouseup', endDrag);
            document.removeEventListener('touchend', endDrag);
        };

        document.addEventListener('mousemove', handleDrag);
        document.addEventListener('touchmove', handleDrag, { passive: false });
        document.addEventListener('mouseup', endDrag);
        document.addEventListener('touchend', endDrag);
    },

    setLfoRateFromBpm(index, multiplier) {
        const quarterNoteDuration = 60 / this.bpm;
        const noteDuration = quarterNoteDuration / multiplier;
        const targetHz = 1 / noteDuration;
        this.lfos[index].rate = Math.max(LFO.RATE_MIN, Math.min(LFO.RATE_MAX, Math.round(targetHz * LFO.PHASE_MULTIPLIER)));
        this.$nextTick(() => this.drawLfoWaveform(index));
    },

    isRateButtonActive(index, multiplier) {
        const quarterNoteDuration = 60 / this.bpm;
        const noteDuration = quarterNoteDuration / multiplier;
        const targetHz = 1 / noteDuration;
        return this.lfos[index].rate === Math.round(targetHz * LFO.PHASE_MULTIPLIER);
    },

    getRateButtonLabel(mult) {
        return { 0.25: '1', 0.5: '½', [1/3]: '⅓', 1: '¼', 2: '⅛', 4: '1/16' }[mult];
    }
}));

Alpine.start();
