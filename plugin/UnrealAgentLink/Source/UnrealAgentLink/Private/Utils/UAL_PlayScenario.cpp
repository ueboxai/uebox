#include "UAL_PlayScenario.h"

#include "UAL_InputCommands.h"
#include "Components/SceneComponent.h"
#include "Components/TextBlock.h"
#include "EngineUtils.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PawnMovementComponent.h"
#include "GameFramework/PlayerController.h"
#include "UObject/UnrealType.h"

namespace
{
TSharedPtr<FJsonValue> ReadObservedValue(AActor* Actor, const FString& Path)
{
	// Only a direct property, component or text widget owned by the target.
	// Do not traverse arbitrary object references or invoke Blueprint getters.
	FString Part, Field;
	if (Path.Split(TEXT("."), &Part, &Field))
	{
		UObject* Object = nullptr;
		if (FObjectPropertyBase* Prop = FindFProperty<FObjectPropertyBase>(Actor->GetClass(), FName(*Part)))
		{
			Object = Prop->GetObjectPropertyValue_InContainer(Actor);
		}
		if (!Object)
		{
			for (UActorComponent* Component : Actor->GetComponents())
			{
				if (Component && Component->GetFName() == FName(*Part)) { Object = Component; break; }
			}
		}
		if (IsValid(Object) && Object->IsIn(Actor))
		{
			if (USceneComponent* Component = Cast<USceneComponent>(Object))
			{
				if (Field == TEXT("visible")) return MakeShared<FJsonValueBoolean>(Component->IsVisible());
				if (Field == TEXT("yaw")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Yaw);
				if (Field == TEXT("pitch")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Pitch);
				if (Field == TEXT("roll")) return MakeShared<FJsonValueNumber>(Component->GetRelativeRotation().Roll);
			}
			if (UTextBlock* Label = Cast<UTextBlock>(Object))
			{
				if (Field == TEXT("text")) return MakeShared<FJsonValueString>(Label->GetText().ToString().Left(128));
			}
		}
	}
	else
	{
		if (Path == TEXT("yaw")) return MakeShared<FJsonValueNumber>(Actor->GetActorRotation().Yaw);
		if (Path == TEXT("hidden")) return MakeShared<FJsonValueBoolean>(Actor->IsHidden());
		FProperty* Prop = FindFProperty<FProperty>(Actor->GetClass(), FName(*Path));
		if (Prop && Prop->HasAnyPropertyFlags(CPF_Edit | CPF_BlueprintVisible))
		{
			const void* Value = Prop->ContainerPtrToValuePtr<void>(Actor);
			if (FBoolProperty* Bool = CastField<FBoolProperty>(Prop))
				return MakeShared<FJsonValueBoolean>(Bool->GetPropertyValue(Value));
			if (FNumericProperty* Number = CastField<FNumericProperty>(Prop))
				return MakeShared<FJsonValueNumber>(Number->IsFloatingPoint()
					? Number->GetFloatingPointPropertyValue(Value) : double(Number->GetSignedIntPropertyValue(Value)));
			if (FStrProperty* String = CastField<FStrProperty>(Prop))
				return MakeShared<FJsonValueString>(String->GetPropertyValue(Value).Left(128));
			if (FTextProperty* Text = CastField<FTextProperty>(Prop))
				return MakeShared<FJsonValueString>(Text->GetPropertyValue(Value).ToString().Left(128));
		}
	}
	return MakeShared<FJsonValueNull>();
}
}

bool FUAL_PlayScenario::Parse(const FJsonObject& Data)
{
	const TArray<TSharedPtr<FJsonValue>>* Actions = nullptr;
	if (!Data.TryGetStringArrayField(TEXT("targets"), Targets) || Targets.Num() < 1 || Targets.Num() > 16 ||
		!Data.TryGetStringArrayField(TEXT("watch"), Watch) || Watch.Num() < 1 || Watch.Num() > 8 ||
		!Data.TryGetArrayField(TEXT("steps"), Actions) || Actions->Num() < 1 || Actions->Num() > 8 ||
		Actions->Num() * Targets.Num() > 96) return false;
	for (const FString& Name : Targets) if (Name.IsEmpty() || Name.Len() > 128) return false;
	for (const FString& Path : Watch) if (Path.IsEmpty() || Path.Len() > 96) return false;
	for (const auto& Item : *Actions)
	{
		const TSharedPtr<FJsonObject>* Ptr = nullptr;
		if (!Item->TryGetObject(Ptr)) return false;
		const FJsonObject& Action = **Ptr;
		FStep& Step = Steps.AddDefaulted_GetRef();
		Action.TryGetNumberField(TEXT("wait_frames"), Step.Wait);
		Action.TryGetNumberField(TEXT("hold_frames"), Step.Hold);
		Action.TryGetBoolField(TEXT("frame"), Step.bFrame);
		if (Step.Wait < 1 || Step.Wait > 120 || Step.Hold < 1 || Step.Hold > 120) return false;
		if (Action.HasField(TEXT("offset")))
		{
			const TArray<TSharedPtr<FJsonValue>>* V = nullptr;
			if (!Action.TryGetArrayField(TEXT("offset"), V) || V->Num() != 3) return false;
			FVector Location;
			for (int32 I = 0; I < 3; ++I)
			{
				double Number;
				if (!(*V)[I]->TryGetNumber(Number) || !FMath::IsFinite(Number) || FMath::Abs(Number) > 100000) return false;
				Location[I] = Number;
			}
			Step.Offset = Location;
		}
		if (Action.HasField(TEXT("walk_to_cm")) && (!Action.TryGetNumberField(TEXT("walk_to_cm"), Step.Radius)
			|| Step.Radius < 1 || Step.Radius > 100000)) return false;
		if (Action.HasField(TEXT("key")))
		{
			FString Key;
			if (!Action.TryGetStringField(TEXT("key"), Key) || Key.Len() > 64) return false;
			Step.Key = FKey(FName(*Key));
			if (!Step.Key.IsValid()) return false;
		}
		if (int32(Step.Offset.IsSet()) + int32(Step.Radius > 0) + int32(Step.Key.IsValid()) > 1) return false;
	}
	return true;
}

void FUAL_PlayScenario::ReleaseKey()
{
	if (KeyWorld.IsValid()) FUAL_InputCommands::SendPlayKey(KeyWorld.Get(), HeldKey, IE_Released);
	KeyWorld.Reset();
}

void FUAL_PlayScenario::Tick(UWorld* World, TFunctionRef<void()> Capture)
{
	if (Done() || !World || World->WorldType != EWorldType::PIE ||
		World->GetTimeSeconds() < 0.4 || World->GetTimeSeconds() <= LastTime) return;
	LastTime = World->GetTimeSeconds();
	APlayerController* PC = World->GetFirstPlayerController();
	APawn* Pawn = PC ? PC->GetPawn() : nullptr;
	if (!Pawn) return;
	const FString& Name = Targets[TargetIndex];
	const FStep& Step = Steps[StepIndex];
	if (StepIndex == 0 && Ticks == 0)
	{
		for (TActorIterator<AActor> It(World); It; ++It)
		{
			if (It->GetActorLabel(false) != Name && It->GetName() != Name) continue;
			if (Target.IsValid()) { Error = TEXT("Ambiguous PIE actor: ") + Name; return; }
			Target = *It;
		}
		if (!Target.IsValid()) { Error = TEXT("Missing PIE actor: ") + Name; return; }
	}
	if (Step.Key.IsValid() && Ticks > 0 && Ticks <= Step.Hold)
	{
		// Non-consuming bindings still receive the key. Verify player input
		// separately from the viewport's handled return value.
		bPlayerInput |= PC->WasInputKeyJustPressed(Step.Key) || PC->IsInputKeyDown(Step.Key);
		if (Ticks == Step.Hold) ReleaseKey();
	}
	if (!Target.IsValid() || Target->GetWorld() != World)
	{
		Error = TEXT("PIE target disappeared: ") + Name;
		return;
	}
	const FVector Goal = Target->GetActorLocation();
	if (Ticks++ == 0)
	{
		if (Step.Offset.IsSet())
		{
			if (UPawnMovementComponent* Move = Pawn->GetMovementComponent()) Move->StopMovementImmediately();
			if (!Pawn->SetActorLocation(Goal + Step.Offset.GetValue(), false, nullptr, ETeleportType::TeleportPhysics))
			{
				Error = TEXT("Failed to position player near ") + Name;
				return;
			}
			PC->SetControlRotation(FRotator(0, (Goal - Pawn->GetActorLocation()).Rotation().Yaw, 0));
		}
		if (Step.Key.IsValid())
		{
			bPlayerInput = false;
			KeyWorld = World;
			HeldKey = Step.Key;
			bAccepted = FUAL_InputCommands::SendPlayKey(World, Step.Key, IE_Pressed);
		}
		return;
	}
	if (Step.Key.IsValid() && Ticks <= Step.Hold + 1) return;
	if (Step.Radius > 0)
	{
		const FVector Direction = Goal - Pawn->GetActorLocation();
		if (Ticks > 240) { Error = TEXT("Could not approach ") + Name; return; }
		if (Direction.Size2D() > Step.Radius)
		{
			PC->SetControlRotation(FRotator(0, Direction.Rotation().Yaw, 0));
			Pawn->AddMovementInput(Direction.GetSafeNormal2D());
			Settle = 0;
			return;
		}
	}
	if (++Settle < Step.Wait) return;
	TSharedPtr<FJsonObject> Row = MakeShared<FJsonObject>();
	Row->SetStringField(TEXT("target"), Name);
	Row->SetNumberField(TEXT("step"), StepIndex);
	Row->SetNumberField(TEXT("time"), FMath::RoundToDouble(LastTime * 100) / 100);
	const FVector Position = Pawn->GetActorLocation();
	Row->SetNumberField(TEXT("distance_xy"), FMath::RoundToDouble(FVector::Dist2D(Position, Goal) * 10) / 10);
	TArray<TSharedPtr<FJsonValue>> XYZ;
	for (int32 I = 0; I < 3; ++I) XYZ.Add(MakeShared<FJsonValueNumber>(FMath::RoundToDouble(Position[I])));
	Row->SetArrayField(TEXT("player"), XYZ);
	if (Step.Key.IsValid())
	{
		Row->SetStringField(TEXT("key"), Step.Key.ToString());
		Row->SetBoolField(TEXT("viewport_handled"), bAccepted);
		Row->SetBoolField(TEXT("player_input"), bPlayerInput);
	}
	TSharedPtr<FJsonObject> Values = MakeShared<FJsonObject>();
	for (const FString& Path : Watch) Values->SetField(Path, ReadObservedValue(Target.Get(), Path));
	Row->SetObjectField(TEXT("values"), Values);
	Samples.Add(MakeShared<FJsonValueObject>(Row));
	if (Step.bFrame && TargetIndex == 0) Capture();
	Ticks = Settle = 0;
	if (++StepIndex == Steps.Num())
	{
		++TargetIndex;
		Target.Reset();
		StepIndex = 0;
	}
}

TSharedPtr<FJsonObject> FUAL_PlayScenario::Report() const
{
	TSharedPtr<FJsonObject> Out = MakeShared<FJsonObject>();
	Out->SetArrayField(TEXT("samples"), Samples);
	Out->SetBoolField(TEXT("complete"), TargetIndex == Targets.Num() && Error.IsEmpty());
	if (!Error.IsEmpty()) Out->SetStringField(TEXT("error"), Error);
	else if (!Done()) Out->SetStringField(TEXT("error"), TEXT("PIE ended before all steps ran. Check possession, duration and target reachability."));
	return Out;
}
