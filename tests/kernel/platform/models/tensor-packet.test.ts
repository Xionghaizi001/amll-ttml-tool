import { describe, expect, it } from "vitest";
import {
	checkedTensorByteLength,
	decodeTensorPacket,
	encodeTensorPacket,
	ModelRuntimeError,
	type NamedTensor,
} from "$/kernel/platform/models";

describe("binary tensor packet codec", () => {
	it("roundtrips multiple dtypes, scalars, empty tensors, and subarrays", () => {
		const sourceAudio = new Float32Array([0, 1.5, -2.25, 99]);
		const slicedAudio = sourceAudio.subarray(1, 3); // non-zero byteOffset

		const tensors: NamedTensor[] = [
			{
				name: "mask",
				dtype: "bool",
				dims: [3],
				data: new Uint8Array([2, 0, 1]),
			},
			{
				name: "audio",
				dtype: "f32",
				dims: [1, 2],
				data: slicedAudio,
			},
			{
				name: "ids",
				dtype: "i64",
				dims: [2],
				data: new BigInt64Array([42n, -7n]),
			},
			{
				name: "empty",
				dtype: "u8",
				dims: [0, 4],
				data: new Uint8Array(0),
			},
			{
				name: "scalar",
				dtype: "i32",
				dims: [],
				data: new Int32Array([123]),
			},
		];

		const encoded = encodeTensorPacket(tensors);
		// Decode from a shifted subarray to verify alignment safety.
		const shifted = new Uint8Array(encoded.byteLength + 3);
		shifted.set(encoded, 3);
		const decoded = decodeTensorPacket(shifted.subarray(3));

		expect(decoded).toHaveLength(5);
		expect(decoded[0]).toEqual({
			name: "mask",
			dtype: "bool",
			dims: [3],
			data: new Uint8Array([1, 0, 1]),
		});
		expect(decoded[1]).toEqual({
			name: "audio",
			dtype: "f32",
			dims: [1, 2],
			data: new Float32Array([1.5, -2.25]),
		});
		expect(decoded[2]).toEqual({
			name: "ids",
			dtype: "i64",
			dims: [2],
			data: new BigInt64Array([42n, -7n]),
		});
		expect(decoded[3]).toEqual({
			name: "empty",
			dtype: "u8",
			dims: [0, 4],
			data: new Uint8Array(0),
		});
		expect(decoded[4]).toEqual({
			name: "scalar",
			dtype: "i32",
			dims: [],
			data: new Int32Array([123]),
		});
	});

	it("matches the cross-language Rust golden byte layout", () => {
		// Golden vector verified identically in src-tauri/tests/unit/models_contract.rs.
		const encoded = encodeTensorPacket([
			{ name: "a", dtype: "u8", dims: [1], data: new Uint8Array([0x7f]) },
			{
				name: "b",
				dtype: "f32",
				dims: [1],
				data: new Float32Array([1.0]),
			},
		]);

		const expectedHeader =
			'{"tensors":[{"name":"a","dtype":"u8","dims":[1],"byteOffset":0,"byteLength":1},{"name":"b","dtype":"f32","dims":[1],"byteOffset":8,"byteLength":4}]}';
		const expectedHeaderBytes = new TextEncoder().encode(expectedHeader);
		const headerEnd = 12 + expectedHeaderBytes.byteLength;
		const payloadStart = (headerEnd + 7) & ~7;

		const view = new DataView(encoded.buffer);
		expect(new TextDecoder().decode(encoded.subarray(0, 4))).toBe("AMLT");
		expect(view.getUint16(4, true)).toBe(1);
		expect(view.getUint16(6, true)).toBe(0);
		expect(view.getUint32(8, true)).toBe(expectedHeaderBytes.byteLength);
		expect(encoded.subarray(12, headerEnd)).toEqual(expectedHeaderBytes);
		expect(
			encoded.subarray(headerEnd, payloadStart).every((b) => b === 0),
		).toBe(true);
		expect(encoded[payloadStart]).toBe(0x7f);
		expect(
			encoded
				.subarray(payloadStart + 1, payloadStart + 8)
				.every((b) => b === 0),
		).toBe(true);
		expect(view.getFloat32(payloadStart + 8, true)).toBe(1.0);
		expect(encoded.byteLength).toBe(payloadStart + 12);
	});

	it("checks all ranges before copying and preserves header order", () => {
		const packet = (ranges: [number, number][]) => {
			const tensors = ranges.map(([byteOffset, byteLength], i) => ({
				name: String(i),
				dtype: "u8",
				dims: [byteLength],
				byteOffset,
				byteLength,
			}));
			const header = new TextEncoder().encode(JSON.stringify({ tensors }));
			const payloadLength = Math.max(
				...ranges.map(([start, len]) => start + len),
			);
			const bytes = new Uint8Array(
				((12 + header.length + 7) & ~7) + payloadLength,
			);
			bytes.set([0x41, 0x4d, 0x4c, 0x54, 1]);
			new DataView(bytes.buffer).setUint32(8, header.length, true);
			bytes.set(header, 12);
			return bytes;
		};

		for (const offset of [0, 8]) {
			const bytes = packet([
				[offset, 16],
				[0, 16],
			]);
			expect(() => decodeTensorPacket(bytes)).toThrowError(/overlap/);
		}
		const bytes = packet([
			[16, 8],
			[8, 0],
			[0, 16],
		]);
		const tensors = decodeTensorPacket(bytes);
		expect(tensors.map((tensor) => tensor.name)).toEqual(["0", "1", "2"]);
		expect(tensors[1].data).toHaveLength(0);
		const oversized = packet(
			Array.from({ length: 129 }, () => [0, 2 * 1024 * 1024]),
		);
		expect(() => decodeTensorPacket(oversized)).toThrowError(
			/exceeds packet limit/,
		);
	});

	it("rejects malformed headers, bad alignment, duplicates, and overflows", () => {
		expect(() => decodeTensorPacket(new Uint8Array([1, 2, 3]))).toThrowError(
			ModelRuntimeError,
		);

		const valid = encodeTensorPacket([
			{ name: "x", dtype: "f32", dims: [2], data: new Float32Array([1, 2]) },
		]);

		const badMagic = valid.slice();
		badMagic[0] = 0x58;
		expect(() => decodeTensorPacket(badMagic)).toThrowError(
			/invalid tensor packet magic/,
		);

		const badVersion = valid.slice();
		badVersion[4] = 2;
		expect(() => decodeTensorPacket(badVersion)).toThrowError(
			/unsupported tensor packet version/,
		);

		const badFlags = valid.slice();
		badFlags[6] = 1;
		expect(() => decodeTensorPacket(badFlags)).toThrowError(
			/unsupported tensor packet flags/,
		);

		expect(() =>
			decodeTensorPacket(valid.subarray(0, valid.byteLength - 1)),
		).toThrowError(/exceeds payload bounds/);

		expect(() =>
			encodeTensorPacket([
				{ name: "dup", dtype: "u8", dims: [1], data: new Uint8Array([1]) },
				{ name: "dup", dtype: "u8", dims: [1], data: new Uint8Array([2]) },
			]),
		).toThrowError(/duplicate tensor name/);

		expect(() =>
			checkedTensorByteLength("i64", [Number.MAX_SAFE_INTEGER, 2]),
		).toThrowError(/overflow/);
	});
});
