import Foundation
let u = URL(fileURLWithPath: "/System/Volumes/Data")
let v = try! u.resourceValues(forKeys: [.volumeAvailableCapacityKey, .volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityForOpportunisticUsageKey])
func g(_ x: Int64?) -> String { String(format: "%.1f GiB", Double(x ?? 0)/1073741824) }
print(String(format: "%.1f GiB", Double(v.volumeAvailableCapacityForImportantUsage ?? 0)/1073741824))
