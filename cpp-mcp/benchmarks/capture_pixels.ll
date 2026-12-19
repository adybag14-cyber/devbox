; Handwritten LLVM IR for the Windows capture benchmark only.
; Four BGRA pixels become exactly twelve BGR bytes. A null column
; table means contiguous input. The tail reads and writes three bytes.
define void @pack_bgr(ptr noalias readonly %src, ptr noalias writeonly %dst,
                      ptr readonly %columns, i64 %count) nounwind {
entry:
  %limit = and i64 %count, -4
  %linear = icmp eq ptr %columns, null
  %short = icmp eq i64 %limit, 0
  br i1 %short, label %tail, label %block

block:
  %x = phi i64 [0, %entry], [%next, %store]
  br i1 %linear, label %adjacent, label %sample

adjacent:
  %addr = getelementptr i32, ptr %src, i64 %x
  %contiguous = load <16 x i8>, ptr %addr, align 1
  br label %store

sample:
  %indices = getelementptr i32, ptr %columns, i64 %x
  %cols = load <4 x i32>, ptr %indices, align 4
  %wide = zext <4 x i32> %cols to <4 x i64>
  %addresses = getelementptr i32, ptr %src, <4 x i64> %wide
  %a = extractelement <4 x ptr> %addresses, i32 0
  %b = extractelement <4 x ptr> %addresses, i32 1
  %c = extractelement <4 x ptr> %addresses, i32 2
  %d = extractelement <4 x ptr> %addresses, i32 3
  %pa = load i32, ptr %a, align 1
  %pb = load i32, ptr %b, align 1
  %pc = load i32, ptr %c, align 1
  %pd = load i32, ptr %d, align 1
  %v1 = insertelement <4 x i32> poison, i32 %pa, i32 0
  %v2 = insertelement <4 x i32> %v1, i32 %pb, i32 1
  %v3 = insertelement <4 x i32> %v2, i32 %pc, i32 2
  %v4 = insertelement <4 x i32> %v3, i32 %pd, i32 3
  %sampled = bitcast <4 x i32> %v4 to <16 x i8>
  br label %store

store:
  %pixels = phi <16 x i8> [%contiguous, %adjacent], [%sampled, %sample]
  %bgr = shufflevector <16 x i8> %pixels, <16 x i8> poison,
    <12 x i32> <i32 0, i32 1, i32 2, i32 4, i32 5, i32 6,
                i32 8, i32 9, i32 10, i32 12, i32 13, i32 14>
  %offset = mul i64 %x, 3
  %out = getelementptr i8, ptr %dst, i64 %offset
  store <12 x i8> %bgr, ptr %out, align 1
  %next = add i64 %x, 4
  %more = icmp ult i64 %next, %limit
  br i1 %more, label %block, label %tail

tail:
  %i = phi i64 [%limit, %entry], [%limit, %store], [%inc, %copy]
  %end = icmp eq i64 %i, %count
  br i1 %end, label %done, label %remaining
remaining:
  br i1 %linear, label %copy, label %lookup
lookup:
  %idx = getelementptr i32, ptr %columns, i64 %i
  %col = load i32, ptr %idx, align 4
  %sx = zext i32 %col to i64
  br label %copy
copy:
  %j = phi i64 [%i, %remaining], [%sx, %lookup]
  %p = getelementptr i32, ptr %src, i64 %j
  %pixel = load i24, ptr %p, align 1
  %pos = mul i64 %i, 3
  %q = getelementptr i8, ptr %dst, i64 %pos
  store i24 %pixel, ptr %q, align 1
  %inc = add i64 %i, 1
  br label %tail
done:
  ret void
}
