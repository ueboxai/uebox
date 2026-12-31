#pragma once

#include "CoreMinimal.h"

/**
 * 找到盒子实际在听的端口。
 *
 * 盒子默认听 17860，被别的程序占用时会换一个空闲端口，并把它写进当前系统账号目录下的
 * 一个文件。写文件的一方在 `src/main/services/websocket/bridgeAnnouncement.ts`，
 * 路径和字段两边必须一致。
 */
namespace UAL_BridgeDiscovery
{
	/** 纯解析：从文件内容里取端口和盒子的进程号，内容不合法返回 false */
	bool Parse(const FString& Json, int32& OutPort, uint32& OutProcessId);

	/** 盒子登记的地址；没有登记、或登记它的盒子已经不在了，返回空串 */
	FString FindUrl();
}
