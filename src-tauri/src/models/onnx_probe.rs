//! Best-effort ONNX signature extraction without loading ORT or allocating weights.
//! Only descend through ModelProto.graph -> inputs/outputs -> tensor shapes.
//! Other length-delimited fields (nodes, initializers, etc.) are skipped by seek.

use std::{
    fs::File,
    io::{BufReader, Read},
    path::Path,
};

use super::{
    fs_utils::ensure_regular_file,
    metadata::{MAX_TENSOR_RANK, MAX_TENSORS_PER_PACKET, TensorDType, TensorSpec},
};

struct Reader {
    file: BufReader<File>,
    pos: u64,
    fields_left: usize,
}

impl Reader {
    fn varint(&mut self, end: u64) -> Option<u64> {
        let mut result = 0;
        for shift in (0..64).step_by(7) {
            if self.pos >= end {
                return None;
            }
            let mut byte = [0];
            self.file.read_exact(&mut byte).ok()?;
            self.pos += 1;
            if shift == 63 && byte[0] > 1 {
                return None;
            }
            result |= u64::from(byte[0] & 127) << shift;
            if byte[0] < 128 {
                return Some(result);
            }
        }
        None
    }

    // The visitor receives (field number, wire type) and either a varint
    // value or the exclusive end of an embedded message.
    fn visit(
        &mut self,
        end: u64,
        mut field: impl FnMut(&mut Self, (u64, u64), u64) -> Option<()>,
    ) -> Option<()> {
        while self.pos < end {
            self.fields_left = self.fields_left.checked_sub(1)?;
            let key = self.varint(end)?;
            let tag = (key >> 3, key & 7);
            let len = match tag.1 {
                0 => {
                    let value = self.varint(end)?;
                    field(self, tag, value)?;
                    continue;
                }
                1 => 8,
                2 => self.varint(end)?,
                5 => 4,
                _ => return None,
            };
            let next = self.pos.checked_add(len).filter(|&n| n <= end)?;
            if tag.1 == 2 {
                field(self, tag, next)?;
            }
            if self.pos != next {
                let skip = i64::try_from(next.checked_sub(self.pos)?).ok()?;
                self.file.seek_relative(skip).ok()?;
                self.pos = next;
            }
        }
        Some(())
    }

    fn shape(&mut self, end: u64) -> Option<Vec<Option<usize>>> {
        let mut dims = Vec::new();
        self.visit(end, |reader, tag, value| {
            if tag == (1, 2) {
                if dims.len() >= MAX_TENSOR_RANK {
                    return None;
                }
                let mut dim = None;
                reader.visit(value, |_, key, n| {
                    if key == (1, 0) {
                        dim = usize::try_from(n.cast_signed()).ok();
                    }
                    Some(())
                })?;
                dims.push(dim);
            }
            Some(())
        })?;
        Some(dims)
    }

    fn tensor_type(&mut self, end: u64) -> Option<(TensorDType, Vec<Option<usize>>)> {
        let mut dtype = None;
        let mut dims = None;
        self.visit(end, |reader, tag, value| {
            match tag {
                (1, 0) => {
                    dtype = Some(match value {
                        1 => TensorDType::F32,
                        2 => TensorDType::U8,
                        6 => TensorDType::I32,
                        7 => TensorDType::I64,
                        9 => TensorDType::Bool,
                        10 => TensorDType::F16,
                        _ => return None,
                    });
                }
                (2, 2) => dims = Some(reader.shape(value)?),
                _ => {}
            }
            Some(())
        })?;
        Some((dtype?, dims?))
    }

    fn tensor(&mut self, end: u64) -> Option<TensorSpec> {
        let mut name = None;
        let mut tensor = None;
        self.visit(end, |reader, tag, value| {
            match tag {
                (1, 2) => {
                    let len = usize::try_from(value - reader.pos).ok()?;
                    if !(1..=1024).contains(&len) {
                        return None;
                    }
                    let mut bytes = vec![0; len];
                    reader.file.read_exact(&mut bytes).ok()?;
                    reader.pos = value;
                    name = Some(String::from_utf8(bytes).ok()?);
                }
                (2, 2) => reader.visit(value, |ty, key, stop| {
                    if key == (1, 2) {
                        tensor = Some(ty.tensor_type(stop)?);
                    }
                    Some(())
                })?,
                _ => {}
            }
            Some(())
        })?;
        let (dtype, dims) = tensor?;
        Some(TensorSpec {
            name: name?,
            dtype,
            dims,
        })
    }
}

pub(super) fn signature(path: &Path) -> Option<(Vec<TensorSpec>, Vec<TensorSpec>)> {
    let end = ensure_regular_file(path).ok()?.len();
    let mut model = Reader {
        file: BufReader::with_capacity(256, File::open(path).ok()?),
        pos: 0,
        fields_left: 65_536,
    };
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    model.visit(end, |reader, tag, value| {
        if tag == (7, 2) {
            reader.visit(value, |graph, key, stop| {
                let specs = match key {
                    (11, 2) => &mut inputs,
                    (12, 2) => &mut outputs,
                    _ => return Some(()),
                };
                if specs.len() >= MAX_TENSORS_PER_PACKET {
                    return None;
                }
                specs.push(graph.tensor(stop)?);
                Some(())
            })?;
        }
        Some(())
    })?;
    Some((inputs, outputs))
}
