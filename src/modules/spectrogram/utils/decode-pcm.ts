export interface DecodedMonoPcm {
	sampleRate: number;
	duration: number;
	pcm: Float32Array;
}

/**
 * Decodes an audio file into a mono Float32Array PCM buffer using Web Audio.
 */
export async function decodeAudioFileToMonoPcm(
	file: File,
	audioContext: AudioContext,
): Promise<DecodedMonoPcm> {
	const encoded = await file.arrayBuffer();
	const decoded = await audioContext.decodeAudioData(encoded);
	const { numberOfChannels, length, sampleRate, duration } = decoded;
	if (numberOfChannels <= 0 || length <= 0 || sampleRate <= 0) {
		throw new Error("Decoded audio buffer is empty");
	}
	if (numberOfChannels === 1) {
		return {
			sampleRate,
			duration,
			pcm: decoded.getChannelData(0).slice(),
		};
	}
	const mono = new Float32Array(length);
	const scale = 1 / numberOfChannels;
	for (let ch = 0; ch < numberOfChannels; ch += 1) {
		const channelData = decoded.getChannelData(ch);
		for (let i = 0; i < length; i += 1) {
			mono[i] += channelData[i] * scale;
		}
	}
	return { sampleRate, duration, pcm: mono };
}
