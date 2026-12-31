#include "UAL_BridgeDiscovery.h"

#include "Dom/JsonObject.h"
#include "HAL/PlatformMisc.h"
#include "HAL/PlatformProcess.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"

#if PLATFORM_WINDOWS
#include "Windows/AllowWindowsPlatformTypes.h"
#include <windows.h>
#include "Windows/HideWindowsPlatformTypes.h"
#else
#include <errno.h>
#include <signal.h>
#endif

namespace UAL_BridgeDiscovery
{
	static FString AnnouncementFile()
	{
#if PLATFORM_WINDOWS
		const FString Root = FPlatformMisc::GetEnvironmentVariable(TEXT("LOCALAPPDATA"));
		const TCHAR* Folder = TEXT("UnrealBox");
#else
		const FString Root = FPlatformMisc::GetEnvironmentVariable(TEXT("HOME"));
		const TCHAR* Folder = TEXT(".unrealbox");
#endif
		return Root.IsEmpty() ? FString() : FPaths::Combine(Root, Folder, TEXT("bridge.json"));
	}

	/**
	 * 不用 FPlatformProcess::IsApplicationRunning：它把「没有权限打开」也当成进程不在，
	 * 而盒子以管理员身份运行、编辑器没有时，走的正是这一条。
	 */
	static bool IsProcessAlive(uint32 ProcessId)
	{
#if PLATFORM_WINDOWS
		const HANDLE Handle = ::OpenProcess(SYNCHRONIZE, 0, ProcessId);
		if (!Handle)
		{
			return ::GetLastError() == ERROR_ACCESS_DENIED;
		}
		const bool bAlive = ::WaitForSingleObject(Handle, 0) == WAIT_TIMEOUT;
		::CloseHandle(Handle);
		return bAlive;
#else
		return ::kill(static_cast<pid_t>(ProcessId), 0) == 0 || errno == EPERM;
#endif
	}

	bool Parse(const FString& Json, int32& OutPort, uint32& OutProcessId)
	{
		TSharedPtr<FJsonObject> Root;
		const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Json);
		double Port = 0;
		double ProcessId = 0;
		if (!FJsonSerializer::Deserialize(Reader, Root) || !Root.IsValid()
			|| !Root->TryGetNumberField(TEXT("port"), Port)
			|| !Root->TryGetNumberField(TEXT("pid"), ProcessId)
			|| Port < 1 || Port > 65535 || ProcessId < 1 || ProcessId > MAX_int32)
		{
			return false;
		}
		OutPort = static_cast<int32>(Port);
		OutProcessId = static_cast<uint32>(ProcessId);
		return true;
	}

	FString FindUrl()
	{
		const FString File = AnnouncementFile();
		FString Json;
		int32 Port = 0;
		uint32 ProcessId = 0;
		// AllowWrite：读的这一刻不能挡住盒子改写它。Silent：没有这个文件是正常情况
		if (File.IsEmpty()
			|| !FFileHelper::LoadFileToString(Json, *File, FFileHelper::EHashOptions::None, FILEREAD_AllowWrite | FILEREAD_Silent)
			|| !Parse(Json, Port, ProcessId)
			|| !IsProcessAlive(ProcessId))
		{
			return FString();
		}
		return FString::Printf(TEXT("ws://127.0.0.1:%d"), Port);
	}
}
