import { ModelRuntimeError } from "./errors";
import type { NamedTensor } from "./inference";
import {
	MAX_TENSOR_HEADER_BYTES,
	MAX_TENSOR_PACKET_BYTES,
	MAX_TENSOR_RANK,
	MAX_TENSORS_PER_PACKET,
	type TensorDType,
} from "./metadata";

export const TENSOR_PACKET_MAGIC = [0x41, 0x4d, 0x4c, 0x54] as const; // "AMLT"
export const TENSOR_PACKET_VERSION = 1 as const;
export const TENSOR_PACKET_FIXED_HEADER_BYTES = 12;
export const TENSOR_PACKET_ALIGNMENT = 8;

const DTYPE_BYTE_SIZES: Readonly<Record<TensorDType, number>> = {
	f32: 4,
	f16: 2,
	i64: 8,
	i32: 4,
	u8: 1,
	bool: 1,
};

export const isTensorDType = (value: unknown): value is TensorDType =>
	typeof value === "string" && Object.hasOwn(DTYPE_BYTE_SIZES, value);

export const tensorDTypeByteSize = (dtype: TensorDType): number =>
	DTYPE_BYTE_SIZES[dtype];

const alignUp = (offset: number, alignment: number): number =>
	(offset + alignment - 1) & ~(alignment - 1);

export const checkedTensorByteLength = (
	dtype: TensorDType,
	dims: readonly number[],
): number => {
	if (dims.length > MAX_TENSOR_RANK) {
		throw new ModelRuntimeError(
			"invalid-input",
			`tensor rank ${dims.length} exceeds limit ${MAX_TENSOR_RANK}`,
		);
	}
	let elements = 1;
	for (const dim of dims) {
		if (!Number.isSafeInteger(dim) || dim < 0) {
			throw new ModelRuntimeError(
				"invalid-input",
				`invalid tensor dimension: ${String(dim)}`,
			);
		}
		if (dim === 0) {
			elements = 0;
			continue;
		}
		if (elements > Math.floor(Number.MAX_SAFE_INTEGER / dim)) {
			throw new ModelRuntimeError(
				"invalid-input",
				"tensor dimensions overflow",
			);
		}
		elements *= dim;
	}
	const elemSize = tensorDTypeByteSize(dtype);
	if (elements > Math.floor(Number.MAX_SAFE_INTEGER / elemSize)) {
		throw new ModelRuntimeError("invalid-input", "tensor byte length overflow");
	}
	return elements * elemSize;
};

interface PacketTensorEntry {
	name: string;
	dtype: TensorDType;
	dims: number[];
	byteOffset: number;
	byteLength: number;
}

interface PacketHeader {
	tensors: PacketTensorEntry[];
}

const isValidTensorView = (tensor: NamedTensor): boolean => {
	switch (tensor.dtype) {
		case "f32":
			return tensor.data instanceof Float32Array;
		case "f16":
			return tensor.data instanceof Uint16Array;
		case "i64":
			return tensor.data instanceof BigInt64Array;
		case "i32":
			return tensor.data instanceof Int32Array;
		case "u8":
		case "bool":
			return tensor.data instanceof Uint8Array;
	}
};

const toTypedTensor = (
	name: string,
	dtype: TensorDType,
	dims: number[],
	rawBytes: Uint8Array,
): NamedTensor => {
	// Copy into a dedicated 8-byte aligned ArrayBuffer so TypedArray views never fail alignment.
	const copy = new Uint8Array(rawBytes.byteLength);
	copy.set(rawBytes);
	const buffer = copy.buffer;
	switch (dtype) {
		case "f32":
			return { name, dtype, dims, data: new Float32Array(buffer) };
		case "f16":
			return { name, dtype, dims, data: new Uint16Array(buffer) };
		case "i64":
			return { name, dtype, dims, data: new BigInt64Array(buffer) };
		case "i32":
			return { name, dtype, dims, data: new Int32Array(buffer) };
		case "u8":
			return { name, dtype, dims, data: copy };
		case "bool":
			return { name, dtype, dims, data: copy };
	}
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Encodes named tensors into the v1 binary `AMLT` packet format matching
 * `src-tauri/src/models/packet.rs` byte-for-byte.
 */
export const encodeTensorPacket = (
	tensors: readonly NamedTensor[],
): Uint8Array => {
	if (tensors.length > MAX_TENSORS_PER_PACKET) {
		throw new ModelRuntimeError(
			"invalid-input",
			`tensor count ${tensors.length} exceeds limit ${MAX_TENSORS_PER_PACKET}`,
		);
	}

	const seenNames = new Set<string>();
	const entries: PacketTensorEntry[] = [];
	const byteViews: Uint8Array[] = [];
	let payloadCursor = 0;

	for (const tensor of tensors) {
		if (typeof tensor.name !== "string" || tensor.name.trim().length === 0) {
			throw new ModelRuntimeError(
				"invalid-input",
				"tensor name must not be empty",
			);
		}
		if (seenNames.has(tensor.name)) {
			throw new ModelRuntimeError(
				"invalid-input",
				`duplicate tensor name: ${tensor.name}`,
			);
		}
		seenNames.add(tensor.name);

		if (!isTensorDType(tensor.dtype) || !isValidTensorView(tensor)) {
			throw new ModelRuntimeError(
				"invalid-input",
				`tensor '${tensor.name}' data view does not match dtype '${String(tensor.dtype)}'`,
			);
		}

		const expectedLen = checkedTensorByteLength(tensor.dtype, tensor.dims);
		const view = new Uint8Array(
			tensor.data.buffer,
			tensor.data.byteOffset,
			tensor.data.byteLength,
		);
		if (view.byteLength !== expectedLen) {
			throw new ModelRuntimeError(
				"invalid-input",
				`tensor '${tensor.name}' byte length ${view.byteLength} does not match expected ${expectedLen}`,
			);
		}

		const alignedOffset = alignUp(payloadCursor, TENSOR_PACKET_ALIGNMENT);
		const nextCursor = alignedOffset + view.byteLength;
		if (nextCursor > MAX_TENSOR_PACKET_BYTES) {
			throw new ModelRuntimeError(
				"payload-too-large",
				`tensor payload exceeds limit ${MAX_TENSOR_PACKET_BYTES}`,
			);
		}

		entries.push({
			name: tensor.name,
			dtype: tensor.dtype,
			dims: [...tensor.dims],
			byteOffset: alignedOffset,
			byteLength: view.byteLength,
		});
		byteViews.push(view);
		payloadCursor = nextCursor;
	}

	const headerBytes = textEncoder.encode(
		JSON.stringify({ tensors: entries } satisfies PacketHeader),
	);
	if (headerBytes.byteLength > MAX_TENSOR_HEADER_BYTES) {
		throw new ModelRuntimeError(
			"payload-too-large",
			`tensor header ${headerBytes.byteLength} bytes exceeds limit ${MAX_TENSOR_HEADER_BYTES}`,
		);
	}

	const headerEnd = TENSOR_PACKET_FIXED_HEADER_BYTES + headerBytes.byteLength;
	const payloadStart = alignUp(headerEnd, TENSOR_PACKET_ALIGNMENT);
	const totalBytes = payloadStart + payloadCursor;
	if (totalBytes > MAX_TENSOR_PACKET_BYTES) {
		throw new ModelRuntimeError(
			"payload-too-large",
			`tensor packet ${totalBytes} bytes exceeds limit ${MAX_TENSOR_PACKET_BYTES}`,
		);
	}

	const packet = new Uint8Array(totalBytes);
	const view = new DataView(packet.buffer);
	packet[0] = TENSOR_PACKET_MAGIC[0];
	packet[1] = TENSOR_PACKET_MAGIC[1];
	packet[2] = TENSOR_PACKET_MAGIC[2];
	packet[3] = TENSOR_PACKET_MAGIC[3];
	view.setUint16(4, TENSOR_PACKET_VERSION, true);
	view.setUint16(6, 0, true);
	view.setUint32(8, headerBytes.byteLength, true);
	packet.set(headerBytes, TENSOR_PACKET_FIXED_HEADER_BYTES);

	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const raw = byteViews[index];
		if (entry.dtype === "bool") {
			const destOffset = payloadStart + entry.byteOffset;
			for (let i = 0; i < raw.byteLength; i++) {
				packet[destOffset + i] = raw[i] === 0 ? 0 : 1;
			}
		} else {
			packet.set(raw, payloadStart + entry.byteOffset);
		}
	}

	return packet;
};

/**
 * Decodes a v1 binary `AMLT` packet into validated named tensors.
 */
export const decodeTensorPacket = (
	input: ArrayBuffer | Uint8Array,
): NamedTensor[] => {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	if (bytes.byteLength > MAX_TENSOR_PACKET_BYTES) {
		throw new ModelRuntimeError(
			"payload-too-large",
			`tensor packet ${bytes.byteLength} bytes exceeds limit ${MAX_TENSOR_PACKET_BYTES}`,
		);
	}
	if (bytes.byteLength < TENSOR_PACKET_FIXED_HEADER_BYTES) {
		throw new ModelRuntimeError("invalid-input", "tensor packet is truncated");
	}
	if (
		bytes[0] !== TENSOR_PACKET_MAGIC[0] ||
		bytes[1] !== TENSOR_PACKET_MAGIC[1] ||
		bytes[2] !== TENSOR_PACKET_MAGIC[2] ||
		bytes[3] !== TENSOR_PACKET_MAGIC[3]
	) {
		throw new ModelRuntimeError("invalid-input", "invalid tensor packet magic");
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = view.getUint16(4, true);
	if (version !== TENSOR_PACKET_VERSION) {
		throw new ModelRuntimeError(
			"invalid-input",
			`unsupported tensor packet version: ${version}`,
		);
	}
	const flags = view.getUint16(6, true);
	if (flags !== 0) {
		throw new ModelRuntimeError(
			"invalid-input",
			`unsupported tensor packet flags: ${flags}`,
		);
	}
	const headerLen = view.getUint32(8, true);
	if (headerLen === 0 || headerLen > MAX_TENSOR_HEADER_BYTES) {
		throw new ModelRuntimeError(
			"invalid-input",
			`invalid tensor header length: ${headerLen}`,
		);
	}

	const headerEnd = TENSOR_PACKET_FIXED_HEADER_BYTES + headerLen;
	const payloadStart = alignUp(headerEnd, TENSOR_PACKET_ALIGNMENT);
	if (payloadStart > bytes.byteLength) {
		throw new ModelRuntimeError(
			"invalid-input",
			"tensor header exceeds packet length",
		);
	}
	for (let i = headerEnd; i < payloadStart; i++) {
		if (bytes[i] !== 0) {
			throw new ModelRuntimeError(
				"invalid-input",
				"tensor header alignment padding must be zero",
			);
		}
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(
			textDecoder.decode(
				bytes.subarray(TENSOR_PACKET_FIXED_HEADER_BYTES, headerEnd),
			),
		);
	} catch {
		throw new ModelRuntimeError(
			"invalid-input",
			"invalid tensor packet header json",
		);
	}

	if (
		parsed === null ||
		typeof parsed !== "object" ||
		!Array.isArray((parsed as { tensors?: unknown }).tensors)
	) {
		throw new ModelRuntimeError(
			"invalid-input",
			"tensor packet header must contain a tensors array",
		);
	}

	const entries = (parsed as { tensors: unknown[] }).tensors;
	if (entries.length > MAX_TENSORS_PER_PACKET) {
		throw new ModelRuntimeError(
			"invalid-input",
			`tensor count ${entries.length} exceeds limit ${MAX_TENSORS_PER_PACKET}`,
		);
	}

	const payload = bytes.subarray(payloadStart);
	const seenNames = new Set<string>();
	const validated: PacketTensorEntry[] = [];
	let total = 0;

	for (const rawEntry of entries) {
		if (
			rawEntry === null ||
			typeof rawEntry !== "object" ||
			Array.isArray(rawEntry)
		) {
			throw new ModelRuntimeError("invalid-input", "invalid tensor entry");
		}
		const entry = rawEntry as Record<string, unknown>;
		if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
			throw new ModelRuntimeError(
				"invalid-input",
				"tensor name must not be empty",
			);
		}
		if (seenNames.has(entry.name)) {
			throw new ModelRuntimeError(
				"invalid-input",
				`duplicate tensor name: ${entry.name}`,
			);
		}
		seenNames.add(entry.name);

		if (!isTensorDType(entry.dtype)) {
			throw new ModelRuntimeError(
				"invalid-input",
				`unsupported tensor dtype: ${String(entry.dtype)}`,
			);
		}
		if (
			!Array.isArray(entry.dims) ||
			!entry.dims.every((dim) => typeof dim === "number")
		) {
			throw new ModelRuntimeError(
				"invalid-input",
				`invalid dims for tensor '${entry.name}'`,
			);
		}
		const dims = entry.dims as number[];
		const expectedLen = checkedTensorByteLength(entry.dtype, dims);
		const byteOffset = entry.byteOffset;
		const byteLength = entry.byteLength;
		if (
			typeof byteOffset !== "number" ||
			!Number.isSafeInteger(byteOffset) ||
			byteOffset < 0 ||
			byteOffset % TENSOR_PACKET_ALIGNMENT !== 0
		) {
			throw new ModelRuntimeError(
				"invalid-input",
				`tensor '${entry.name}' byteOffset is not ${TENSOR_PACKET_ALIGNMENT}-byte aligned`,
			);
		}
		if (
			typeof byteLength !== "number" ||
			!Number.isSafeInteger(byteLength) ||
			byteLength !== expectedLen
		) {
			throw new ModelRuntimeError(
				"invalid-input",
				`tensor '${entry.name}' byteLength does not match expected ${expectedLen}`,
			);
		}
		if (byteOffset + byteLength > payload.byteLength) {
			throw new ModelRuntimeError(
				"invalid-input",
				`tensor '${entry.name}' slice exceeds payload bounds`,
			);
		}

		total += byteLength;
		if (total > MAX_TENSOR_PACKET_BYTES) {
			throw new ModelRuntimeError(
				"payload-too-large",
				"decoded tensor data exceeds packet limit",
			);
		}
		validated.push({
			name: entry.name,
			dtype: entry.dtype,
			dims,
			byteOffset,
			byteLength,
		});
	}

	const ranges = validated
		.filter((entry) => entry.byteLength > 0)
		.sort((a, b) => a.byteOffset - b.byteOffset);
	let end = 0;
	for (const { byteOffset, byteLength } of ranges) {
		if (byteOffset < end) {
			throw new ModelRuntimeError(
				"invalid-input",
				"tensor payload slices overlap",
			);
		}
		end = byteOffset + byteLength;
	}

	return validated.map(({ name, dtype, dims, byteOffset, byteLength }) =>
		toTypedTensor(
			name,
			dtype,
			dims,
			payload.subarray(byteOffset, byteOffset + byteLength),
		),
	);
};
